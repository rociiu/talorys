import { DEV_SESSION_COOKIE, SESSION_COOKIE } from "@talorys/shared";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { CliError } from "./errors";
import { readManifest } from "./manifest";
import type { Ui } from "./ui";

const CSRF_HEADER = "x-talorys-request";

export interface BackupCliOptions {
  dir: string;
  targetDir: string;
  url?: string;
  password?: string;
  fetch?: typeof fetch;
}

interface ManifestVersionEntry {
  id: string;
  size_bytes: number;
  sha256: string | null;
  state: string;
}

interface FilesBackupManifestPayload {
  format: string;
  version: number;
  snapshot_id: string;
  pin_id?: string;
  versions: ManifestVersionEntry[];
}

function resolveOrigin(opts: { dir: string; url?: string }): string {
  const candidate = opts.url ?? readManifest(resolve(opts.dir))?.public_url ?? null;
  if (!candidate) {
    throw new CliError(
      "No Talorys URL found.",
      "Run this inside your Talorys installation directory, or pass --url https://your-talorys.pages.dev.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CliError(`Invalid URL: ${candidate}`);
  }
  return parsed.origin;
}

async function resolveOwnerPassword(ui: Ui, provided?: string): Promise<string> {
  if (provided) return provided;
  if (!ui.interactive) {
    throw new CliError(
      "Owner password is required to authenticate with Talorys.",
      "Run interactively or provide TALORYS_OWNER_PASSWORD in the environment.",
    );
  }
  return ui.password("Enter your Talorys owner password");
}

function extractSessionCookie(res: Response, origin: string): string | null {
  const name = new URL(origin).protocol === "https:" ? SESSION_COOKIE : DEV_SESSION_COOKIE;
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  for (const raw of cookies) {
    const pair = raw.split(";")[0]?.trim();
    if (pair?.startsWith(`${name}=`)) return pair;
  }
  return null;
}

async function loginSession(origin: string, password: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${origin}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      [CSRF_HEADER]: "1",
    },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    throw new CliError(`Sign-in failed (HTTP ${res.status}).`, "Verify your owner password and deployment URL.");
  }
  const cookie = extractSessionCookie(res, origin);
  if (!cookie) {
    throw new CliError("Sign-in succeeded but no session cookie was returned.");
  }
  return cookie;
}

async function sha256File(filePath: string): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => resolvePromise({ sha256: hash.digest("hex"), bytes }));
  });
}

/**
 * Streaming, bounded-memory complete Files backup to a local directory.
 * Streams one binary object at a time to disk while verifying SHA-256 and skips
 * already-verified local files on resume. Always releases the server export pin.
 */
export async function backupFilesCli(
  opts: BackupCliOptions,
  ui: Ui,
): Promise<{ exported: number; resumed: number; missing: number; failed: string[] }> {
  const fetchImpl = opts.fetch ?? fetch;
  const origin = resolveOrigin(opts);
  const outDir = resolve(opts.targetDir);
  mkdirSync(outDir, { recursive: true });

  const password = await resolveOwnerPassword(ui, opts.password);
  const cookie = await ui.step("Signing in to Talorys", () => loginSession(origin, password, fetchImpl), () => "Authenticated");

  const headers = {
    cookie,
    origin,
    [CSRF_HEADER]: "1",
  };

  const manifestRes = await fetchImpl(`${origin}/api/files/backup/export`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ pin: true }),
  });
  if (!manifestRes.ok) {
    throw new CliError(`Failed to start pinned backup export (HTTP ${manifestRes.status}).`);
  }
  const manifest = (await manifestRes.json()) as FilesBackupManifestPayload;
  const pinId = manifest.pin_id;

  let exported = 0;
  let resumed = 0;
  let missing = 0;
  const failed: string[] = [];

  try {
    const manifestPath = join(outDir, "talorys-files-manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    const ready = manifest.versions.filter((v) => v.state === "ready");
    missing = manifest.versions.length - ready.length;

    for (const v of ready) {
      const destPath = join(outDir, `${v.id}.bin`);
      // Resumable export: skip versions already on disk with matching exact size & SHA-256.
      if (existsSync(destPath) && v.sha256) {
        try {
          const existing = await sha256File(destPath);
          if (existing.bytes === v.size_bytes && existing.sha256.toLowerCase() === v.sha256.toLowerCase()) {
            resumed++;
            continue;
          }
        } catch {
          /* re-download */
        }
      }

      const tmpPath = `${destPath}.part`;
      try {
        const qs = pinId ? `?pin_id=${encodeURIComponent(pinId)}` : "";
        const objRes = await fetchImpl(`${origin}/api/files/backup/objects/${encodeURIComponent(v.id)}${qs}`, {
          method: "GET",
          headers,
        });
        if (!objRes.ok) {
          if (objRes.status === 404) {
            missing++;
          } else {
            failed.push(`${v.id} (HTTP ${objRes.status})`);
          }
          continue;
        }
        const hash = createHash("sha256");
        let observed = 0;
        const ws = createWriteStream(tmpPath, { mode: 0o600 });
        try {
          if (objRes.body) {
            const reader = objRes.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              observed += value.byteLength;
              hash.update(value);
              if (!ws.write(value)) {
                await new Promise<void>((r, rej) => {
                  ws.once("drain", r);
                  ws.once("error", rej);
                });
              }
            }
          } else {
            const buf = Buffer.from(await objRes.arrayBuffer());
            observed = buf.byteLength;
            hash.update(buf);
            ws.write(buf);
          }
          await new Promise<void>((r, rej) => {
            ws.end(() => r());
            ws.once("error", rej);
          });
        } catch (err) {
          ws.destroy();
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
          throw err;
        }

        if (observed !== v.size_bytes) {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
          failed.push(`${v.id} (size mismatch: expected ${v.size_bytes}, got ${observed})`);
          continue;
        }
        if (v.sha256) {
          const digest = hash.digest("hex");
          if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
            if (existsSync(tmpPath)) unlinkSync(tmpPath);
            failed.push(`${v.id} (SHA-256 mismatch)`);
            continue;
          }
        }
        renameSync(tmpPath, destPath);
        exported++;
      } catch (err) {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
        failed.push(`${v.id} (${err instanceof Error ? err.message : "download error"})`);
      }
    }
  } finally {
    if (pinId) {
      await fetchImpl(`${origin}/api/files/backup/pins/${encodeURIComponent(pinId)}`, {
        method: "DELETE",
        headers,
      }).catch(() => {});
    }
  }

  return { exported, resumed, missing, failed };
}

/**
 * Streaming, bounded-memory complete Files restore from a local backup directory.
 * Uploads the manifest first, then streams only `awaiting_version_ids` `.bin` files one at a time.
 */
export async function restoreFilesCli(
  opts: BackupCliOptions,
  ui: Ui,
): Promise<{ filesImported: number; restored: number; reused: number; missing: number; failed: string[]; conflicts: number }> {
  const fetchImpl = opts.fetch ?? fetch;
  const origin = resolveOrigin(opts);
  const srcDir = resolve(opts.targetDir);
  const manifestPath = join(srcDir, "talorys-files-manifest.json");
  if (!existsSync(manifestPath)) {
    throw new CliError(`Manifest not found at ${manifestPath}.`, "Point --from to a folder containing talorys-files-manifest.json.");
  }

  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    throw new CliError(`${manifestPath} is not valid JSON.`);
  }

  const password = await resolveOwnerPassword(ui, opts.password);
  const cookie = await ui.step("Signing in to Talorys", () => loginSession(origin, password, fetchImpl), () => "Authenticated");

  const headers = {
    cookie,
    origin,
    [CSRF_HEADER]: "1",
  };

  const impRes = await fetchImpl(`${origin}/api/files/backup/import/manifest`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(manifestJson),
  });
  if (!impRes.ok) {
    throw new CliError(`Manifest import failed (HTTP ${impRes.status}).`);
  }
  const { imported } = (await impRes.json()) as {
    imported: {
      files_imported: number;
      versions_reused: number;
      awaiting_version_ids: string[];
      conflicts: { version_id: string; reason: string }[];
    };
  };

  let restored = 0;
  let reused = imported.versions_reused;
  let missing = 0;
  const failed: string[] = [];

  for (const versionId of imported.awaiting_version_ids) {
    const binPath = join(srcDir, `${versionId}.bin`);
    if (!existsSync(binPath)) {
      missing++;
      continue;
    }
    try {
      const size = statSync(binPath).size;
      const bodyStream = Readable.toWeb(createReadStream(binPath)) as unknown as ReadableStream<Uint8Array>;
      const putRes = await fetchImpl(`${origin}/api/files/backup/import/objects/${encodeURIComponent(versionId)}`, {
        method: "PUT",
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
        body: bodyStream,
        // Node fetch requires duplex: "half" for streaming request bodies.
        ...({ duplex: "half" } as Record<string, unknown>),
      });
      if (!putRes.ok) {
        failed.push(`${versionId} (HTTP ${putRes.status})`);
        continue;
      }
      const { object } = (await putRes.json()) as { object: { reused: boolean } };
      if (object.reused) reused++;
      else restored++;
    } catch (err) {
      failed.push(`${versionId} (${err instanceof Error ? err.message : "upload error"})`);
    }
  }

  return {
    filesImported: imported.files_imported,
    restored,
    reused,
    missing,
    failed,
    conflicts: imported.conflicts.length,
  };
}
