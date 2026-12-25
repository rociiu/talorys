import {
  DEV_SESSION_COOKIE,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_MANIFEST_FILENAME,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_LIMITS,
  SESSION_COOKIE,
  canonicalPartRecordsJson,
  evaluateBackupCompletion,
  evaluateRestoreCompletion,
  fileBackupIndexSchema,
  fileBackupManifestSchema,
  fileBackupVersionSchema,
  fileBackupPartSchema,
  fileBackupPartFilename,
  manifestDigestInput,
  validateFileBackupIndexStructure,
  type BackupCompletionStatus,
  type BackupIssueCode,
  type FileBackupExportSessionInfo,
  type FileBackupImportPendingPage,
  type FileBackupImportSessionInfo,
  type FileBackupManifestIndex,
  type FileBackupPartDescriptor,
  type FilesBackupCounters,
  type FilesRestoreCounters,
} from "@talorys/shared";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { CliError } from "./errors";
import { readManifest } from "./manifest";
import type { Ui } from "./ui";

const CSRF_HEADER = "x-talorys-request";
const PIN_RENEW_INTERVAL_MS = Math.floor(FILE_LIMITS.exportPinTtlMs / 2);

export interface BackupCliOptions {
  dir: string;
  targetDir: string;
  url?: string;
  password?: string;
  partMaxBytes?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface BackupCliResult {
  status: BackupCompletionStatus;
  issues: BackupIssueCode[];
  counters: FilesBackupCounters;
  formatVersion: 1 | 2;
  /** Backwards-friendly summary fields */
  exported: number;
  resumed: number;
  missing: number;
  failed: string[];
  details: {
    knownMissingSource: string[];
    unexpectedMissingR2: string[];
    integrityMismatches: string[];
    failedTransfers: string[];
    unverified: string[];
  };
}

export interface RestoreCliResult {
  status: BackupCompletionStatus;
  issues: BackupIssueCode[];
  counters: FilesRestoreCounters;
  formatVersion: 1 | 2;
  /** Backwards-friendly summary fields */
  filesImported: number;
  restored: number;
  reused: number;
  missing: number;
  failed: string[];
  conflicts: number;
  details: {
    knownMissingSource: string[];
    missingLocal: string[];
    integrityMismatches: string[];
    failedTransfers: string[];
    conflicts: { version_id: string; reason: string }[];
    skippedLinks: { link_id: string; reason: string }[];
    unverified: string[];
  };
}

// Older servers may omit descriptive fields. Validate the transfer contract
// while retaining the original payload for restore, including unknown metadata.
const legacyExportSchema = fileBackupManifestSchema.pick({
  format: true, version: true, snapshot_id: true, pin_id: true,
}).extend({
  versions: fileBackupVersionSchema.pick({ id: true, size_bytes: true, sha256: true, state: true }).array(),
});

interface ServerImportSummary {
  folders_imported?: number;
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary?: number;
  awaiting_version_ids: string[];
  awaiting_truncated?: boolean;
  unverified_version_ids?: string[];
  unverified_count?: number;
  known_missing_version_ids?: string[];
  known_missing_source_count?: number;
  links_imported?: number;
  skipped_links?: { link_id: string; reason: string }[];
  skipped_links_count?: number;
  conflicts: { version_id: string; reason: string }[];
  conflicts_count?: number;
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

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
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

function writeFileAtomic(destPath: string, content: Uint8Array | string): void {
  const tmpPath = `${destPath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });
  renameSync(tmpPath, destPath);
}

async function readApiErrorBody(res: Response): Promise<{ code?: string; reason?: string; message?: string }> {
  try {
    const body = (await res.json()) as { error?: { code?: string; reason?: string; message?: string } };
    return body.error ?? {};
  } catch {
    return {};
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}

function isIntegrityError(err: { reason?: string; message?: string }): boolean {
  if (err.reason === "FILES_CHECKSUM_MISMATCH" || err.reason === "FILES_UPLOAD_SIZE_MISMATCH") return true;
  const msg = err.message ?? "";
  return /sha-?256|checksum|size mismatch|byte count|does not match|exceeds.*size|ended early/i.test(msg);
}

/**
 * Streaming, bounded-memory complete Files backup to a local directory.
 * Uses the v2 cursor-based multipart manifest format (with graceful fallback to v1 on older servers),
 * verifies every part and binary with SHA-256, skips already-verified local binaries on resume,
 * periodically renews long-running pins, and always releases the server export pin.
 */
export async function backupFilesCli(opts: BackupCliOptions, ui: Ui): Promise<BackupCliResult> {
  const stagedParts: string[] = [];
  try {
    return await exportSnapshot(opts, ui, stagedParts);
  } finally {
    // Only files written with this run's unique suffix can be discarded here.
    for (const path of stagedParts) {
      try { unlinkSync(path); } catch { ui.warn(`Could not remove unused metadata part: ${path}`); }
    }
  }
}

async function exportSnapshot(opts: BackupCliOptions, ui: Ui, stagedParts: string[]): Promise<BackupCliResult> {
  const fetchImpl = opts.fetch ?? fetch;
  const origin = resolveOrigin(opts);
  const outDir = resolve(opts.targetDir);
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, FILE_BACKUP_MANIFEST_FILENAME);
  const replacing = existsSync(manifestPath);
  // The root manifest is the commit point. Never modify anything it may reference.
  const generation = randomUUID();
  let pendingManifest: string | undefined;

  const password = await resolveOwnerPassword(ui, opts.password);
  const cookie = await ui.step("Signing in to Talorys", () => loginSession(origin, password, fetchImpl), () => "Authenticated");

  const headers = {
    cookie,
    origin,
    [CSRF_HEADER]: "1",
  };

  let formatVersion: 1 | 2 = 2;
  let pinId: string | undefined;
  let snapshotId: string | undefined;
  let lastPinRenewMs = Date.now();
  let metadataPartsExported = 0;
  let metadataPartsTotal = 0;
  let exported = 0;
  let reused = 0;
  let cancelled = false;
  const details: BackupCliResult["details"] = {
    knownMissingSource: [],
    unexpectedMissingR2: [],
    integrityMismatches: [],
    failedTransfers: [],
    unverified: [],
  };

  const maybeRenewPin = async () => {
    if (!pinId) return;
    const nowMs = Date.now();
    if (nowMs - lastPinRenewMs < PIN_RENEW_INTERVAL_MS) return;
    lastPinRenewMs = nowMs;
    await fetchImpl(`${origin}/api/files/backup/pins/${encodeURIComponent(pinId)}/renew`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
      signal: opts.signal,
    }).catch(() => {});
  };

  const downloadVersion = async (v: { id: string; size_bytes: number; sha256: string | null; state: string }) => {
    if (v.state !== "ready") {
      details.knownMissingSource.push(v.id);
      return;
    }
    const destPath = join(outDir, `${v.id}.bin`);
    if (existsSync(destPath) && v.sha256) {
      try {
        const existing = await sha256File(destPath);
        if (existing.bytes === v.size_bytes && existing.sha256.toLowerCase() === v.sha256.toLowerCase()) {
          reused++;
          return;
        }
      } catch {
        /* re-download */
      }
    }

    if (replacing && existsSync(destPath)) {
      details.integrityMismatches.push(`${v.id} (existing binary differs or cannot be verified, use a fresh --out directory)`);
      return;
    }
    await maybeRenewPin();

    const tmpPath = `${destPath}.${generation}.part`;
    try {
      const qs = pinId ? `?pin_id=${encodeURIComponent(pinId)}` : "";
      const objRes = await fetchImpl(`${origin}/api/files/backup/objects/${encodeURIComponent(v.id)}${qs}`, {
        method: "GET",
        headers,
        signal: opts.signal,
      });
      if (!objRes.ok) {
        const errBody = await readApiErrorBody(objRes);
        if (objRes.status === 404 || errBody.reason === "FILES_CONTENT_MISSING") {
          details.unexpectedMissingR2.push(`${v.id} (HTTP ${objRes.status})`);
        } else {
          details.failedTransfers.push(`${v.id} (HTTP ${objRes.status}${errBody.message ? `: ${errBody.message}` : ""})`);
        }
        return;
      }
      const hash = createHash("sha256");
      let observed = 0;
      const ws = createWriteStream(tmpPath, { mode: 0o600 });
      try {
        if (objRes.body) {
          const reader = objRes.body.getReader();
          for (;;) {
            if (opts.signal?.aborted) {
              await reader.cancel().catch(() => {});
              throw new DOMException("Aborted", "AbortError");
            }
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
        details.integrityMismatches.push(`${v.id} (size mismatch: expected ${v.size_bytes}, got ${observed})`);
        return;
      }
      if (v.sha256) {
        const digest = hash.digest("hex");
        if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
          details.integrityMismatches.push(`${v.id} (SHA-256 mismatch)`);
          return;
        }
      } else {
        details.unverified.push(v.id);
      }
      renameSync(tmpPath, destPath);
      exported++;
    } catch (err) {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
      if (isAbortError(err) || opts.signal?.aborted) {
        cancelled = true;
        return;
      }
      details.failedTransfers.push(`${v.id} (${err instanceof Error ? err.message : "download error"})`);
    }
  };

  // Start v2 multipart export session (falling back cleanly to legacy v1 only if server returns 404).
  const startBody: Record<string, unknown> = { pin: true };
  if (opts.partMaxBytes !== undefined) startBody.part_max_bytes = opts.partMaxBytes;
  const sessionRes = await fetchImpl(`${origin}/api/files/backup/export/sessions`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(startBody),
    signal: opts.signal,
  });

  if (sessionRes.status === 404) {
    // Legacy v1 single-manifest server fallback.
    formatVersion = 1;
    const manifestRes = await fetchImpl(`${origin}/api/files/backup/export`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ pin: true }),
      signal: opts.signal,
    });
    if (!manifestRes.ok) {
      const errBody = await readApiErrorBody(manifestRes);
      throw new CliError(
        `Failed to start pinned backup export (HTTP ${manifestRes.status}).`,
        errBody.message,
      );
    }
    const payload: unknown = await manifestRes.json();
    pinId = fileBackupManifestSchema.pick({ pin_id: true }).parse(payload).pin_id;
    metadataPartsTotal = 1;

    try {
      const manifest = legacyExportSchema.parse(payload);
      pendingManifest = `${JSON.stringify(payload, null, 2)}\n`;
      metadataPartsExported = 1;

      for (const v of manifest.versions) {
        if (cancelled || opts.signal?.aborted) {
          cancelled = true;
          break;
        }
        await downloadVersion(v);
      }
    } finally {
      if (pinId) {
        await fetchImpl(`${origin}/api/files/backup/pins/${encodeURIComponent(pinId)}`, {
          method: "DELETE",
          headers,
        }).catch(() => {});
      }
    }
  } else {
    if (!sessionRes.ok) {
      const errBody = await readApiErrorBody(sessionRes);
      throw new CliError(
        `Failed to start multipart backup export (HTTP ${sessionRes.status}).`,
        errBody.message,
      );
    }
    const { session } = (await sessionRes.json()) as { session: FileBackupExportSessionInfo };
    pinId = session.pin_id;
    snapshotId = session.snapshot_id;
    const descriptors: FileBackupPartDescriptor[] = [];

    try {
      // Phase 1: Stream bounded metadata parts one at a time directly to disk.
      let cursor: string | null = session.initial_cursor;
      for (;;) {
        if (opts.signal?.aborted) {
          cancelled = true;
          break;
        }
        const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const partRes = await fetchImpl(
          `${origin}/api/files/backup/export/sessions/${encodeURIComponent(session.snapshot_id)}/part${qs}`,
          { method: "GET", headers, signal: opts.signal },
        );
        if (!partRes.ok) {
          const errBody = await readApiErrorBody(partRes);
          throw new CliError(
            `Failed to export metadata part (HTTP ${partRes.status}).`,
            errBody.message ?? "Re-run backup-files to start a clean snapshot.",
          );
        }
        const rawBytes = new Uint8Array(await partRes.arrayBuffer());
        const actualSha = sha256Hex(rawBytes);
        const headerSha = partRes.headers.get("x-backup-part-sha256");
        if (headerSha && headerSha.toLowerCase() !== actualSha) {
          throw new CliError("Metadata part failed SHA-256 verification during transfer.");
        }
        const parsedPart = fileBackupPartSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes)));
        if (!parsedPart.success) {
          throw new CliError("Received malformed metadata part from server.");
        }
        const part = parsedPart.data;
        const computedRecordsSha = sha256Hex(canonicalPartRecordsJson(part.records));
        if (computedRecordsSha !== part.records_sha256.toLowerCase()) {
          throw new CliError(`Metadata part ${part.part_index} failed records_sha256 verification.`);
        }

        if (part.snapshot_id !== snapshotId || part.part_index !== descriptors.length + 1) {
          throw new CliError("Metadata part does not match the current export session or expected part number.");
        }
        // Derive local paths ourselves. A provider header must never select a file to overwrite.
        const base = fileBackupPartFilename(part.part_index);
        const filename = replacing ? base.replace(".json", `-${generation}.json`) : base;
        writeFileAtomic(join(outDir, filename), rawBytes);
        if (replacing) stagedParts.push(join(outDir, filename));
        descriptors.push({
          part_index: part.part_index,
          part_id: part.part_id,
          filename,
          byte_length: rawBytes.byteLength,
          sha256: actualSha,
          records_sha256: computedRecordsSha,
          counts: part.counts,
        });
        metadataPartsExported = descriptors.length;

        const done = partRes.headers.get("x-backup-done") === "true";
        if (done) {
          metadataPartsTotal = descriptors.length;
          break;
        }
        cursor = partRes.headers.get("x-backup-next-cursor");
        if (!cursor) {
          throw new CliError("Server ended multipart export without a continuation cursor.");
        }
      }

      if (!cancelled) {
        const index: FileBackupManifestIndex = {
          format: FILE_BACKUP_FORMAT,
          version: FILE_BACKUP_MULTIPART_VERSION,
          multipart: true,
          snapshot_id: session.snapshot_id,
          ...(session.pin_id ? { pin_id: session.pin_id } : {}),
          exported_at: session.exported_at,
          app_version: session.app_version,
          metadata_only: session.metadata_only,
          part_max_bytes: session.part_max_bytes,
          total_parts: descriptors.length,
          totals: session.totals,
          parts: descriptors,
          manifest_sha256: sha256Hex(manifestDigestInput(descriptors)),
        };
        const structErr = validateFileBackupIndexStructure(fileBackupIndexSchema.parse(index));
        if (structErr) {
          throw new CliError(`Exported backup index failed integrity check: ${structErr}`);
        }
        pendingManifest = `${JSON.stringify(index, null, 2)}\n`;

        // Phase 2: Read each part from disk one at a time and stream its binaries with bounded RAM.
        for (const desc of descriptors) {
          if (cancelled || opts.signal?.aborted) {
            cancelled = true;
            break;
          }
          const partData = fileBackupPartSchema.parse(JSON.parse(readFileSync(join(outDir, desc.filename), "utf8")));
          for (const v of partData.records.versions) {
            if (cancelled || opts.signal?.aborted) {
              cancelled = true;
              break;
            }
            await downloadVersion(v);
          }
        }
      }
    } finally {
      if (pinId) {
        await fetchImpl(`${origin}/api/files/backup/pins/${encodeURIComponent(pinId)}`, {
          method: "DELETE",
          headers,
        }).catch(() => {});
      } else if (snapshotId) {
        await fetchImpl(`${origin}/api/files/backup/export/sessions/${encodeURIComponent(snapshotId)}`, {
          method: "DELETE",
          headers,
        }).catch(() => {});
      }
    }
  }

  cancelled ||= opts.signal?.aborted === true;
  const counters: FilesBackupCounters = {
    metadataPartsExported,
    metadataPartsTotal,
    exported,
    reused,
    knownMissingSource: details.knownMissingSource.length,
    unexpectedMissingR2: details.unexpectedMissingR2.length,
    integrityMismatches: details.integrityMismatches.length,
    failedTransfers: details.failedTransfers.length,
    unverified: details.unverified.length,
    cancelled,
  };
  const evaluation = evaluateBackupCompletion(counters);
  // A first partial export is useful for recovery. A partial refresh must never
  // displace a previous snapshot, even when --allow-partial is set.
  if (pendingManifest && (!replacing || evaluation.status === "complete")) {
    writeFileAtomic(manifestPath, pendingManifest);
    stagedParts.length = 0;
  } else if (replacing) {
    ui.warn("The previous backup manifest was preserved. Retry or choose a fresh --out directory for a separate partial backup.");
  }
  const failed = [...details.integrityMismatches, ...details.failedTransfers];
  const missing = counters.knownMissingSource + counters.unexpectedMissingR2;

  return {
    status: evaluation.status,
    issues: evaluation.issues,
    counters,
    formatVersion,
    exported,
    resumed: reused,
    missing,
    failed,
    details,
  };
}

/**
 * Streaming, bounded-memory complete Files restore from a local backup directory.
 * Supports BOTH v2 multipart backups (resumable staged part upload + per-part retry + paginated pending)
 * and legacy v1 single-manifest backups, with explicit complete/partial/failed classification.
 */
export async function restoreFilesCli(opts: BackupCliOptions, ui: Ui): Promise<RestoreCliResult> {
  const fetchImpl = opts.fetch ?? fetch;
  const origin = resolveOrigin(opts);
  const srcDir = resolve(opts.targetDir);
  const manifestPath = join(srcDir, FILE_BACKUP_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new CliError(
      `Manifest not found at ${manifestPath}.`,
      `Point --from to a folder containing ${FILE_BACKUP_MANIFEST_FILENAME}.`,
    );
  }

  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    throw new CliError(`${manifestPath} is not valid JSON.`);
  }

  const isMultipartV2 =
    typeof manifestJson === "object"
    && manifestJson !== null
    && (manifestJson as { version?: unknown; multipart?: unknown }).version === FILE_BACKUP_MULTIPART_VERSION
    && (manifestJson as { multipart?: unknown }).multipart === true;

  let validatedIndex: FileBackupManifestIndex | null = null;
  if (isMultipartV2) {
    const parsedIdx = fileBackupIndexSchema.safeParse(manifestJson);
    if (!parsedIdx.success) {
      throw new CliError("Multipart backup index is malformed or invalid.");
    }
    const structErr = validateFileBackupIndexStructure(parsedIdx.data);
    if (structErr) {
      throw new CliError(`Multipart backup index failed integrity check: ${structErr}`);
    }
    const expectedManifestSha = sha256Hex(manifestDigestInput(parsedIdx.data.parts));
    if (expectedManifestSha !== parsedIdx.data.manifest_sha256.toLowerCase()) {
      throw new CliError("Multipart backup index failed manifest_sha256 verification.");
    }
    validatedIndex = parsedIdx.data;
  }

  const password = await resolveOwnerPassword(ui, opts.password);
  const cookie = await ui.step("Signing in to Talorys", () => loginSession(origin, password, fetchImpl), () => "Authenticated");

  const headers = {
    cookie,
    origin,
    [CSRF_HEADER]: "1",
  };

  const formatVersion: 1 | 2 = validatedIndex ? 2 : 1;
  let metadataPartsUploaded = 0;
  const metadataPartsTotal = validatedIndex ? validatedIndex.total_parts : 1;
  let importedSummary: ServerImportSummary;
  let restored = 0;
  let reused = 0;
  let cancelled = false;
  const details: RestoreCliResult["details"] = {
    knownMissingSource: [],
    missingLocal: [],
    integrityMismatches: [],
    failedTransfers: [],
    conflicts: [],
    skippedLinks: [],
    unverified: [],
  };

  const uploadBinary = async (versionId: string, sourceMissing: boolean) => {
    const binPath = join(srcDir, `${versionId}.bin`);
    if (!existsSync(binPath)) {
      if (sourceMissing) details.knownMissingSource.push(versionId);
      else details.missingLocal.push(versionId);
      return;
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
        signal: opts.signal,
        // Node fetch requires duplex: "half" for streaming request bodies.
        ...({ duplex: "half" } as Record<string, unknown>),
      });
      if (!putRes.ok) {
        const errBody = await readApiErrorBody(putRes);
        const label = `${versionId} (HTTP ${putRes.status}${errBody.message ? `: ${errBody.message}` : ""})`;
        if (isIntegrityError(errBody)) {
          details.integrityMismatches.push(label);
        } else {
          details.failedTransfers.push(label);
        }
        return;
      }
      const { object } = (await putRes.json()) as { object: { reused: boolean; verified?: boolean } };
      if (object.reused) reused++;
      else restored++;
      if (object.verified === false) details.unverified.push(versionId);
    } catch (err) {
      if (isAbortError(err) || opts.signal?.aborted) {
        cancelled = true;
        return;
      }
      details.failedTransfers.push(`${versionId} (${err instanceof Error ? err.message : "upload error"})`);
    }
  };

  if (validatedIndex) {
    const sessRes = await fetchImpl(`${origin}/api/files/backup/import/sessions`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(validatedIndex),
      signal: opts.signal,
    });
    if (!sessRes.ok) {
      const errBody = await readApiErrorBody(sessRes);
      throw new CliError(`Failed to start multipart restore session (HTTP ${sessRes.status}).`, errBody.message);
    }
    const { session } = (await sessRes.json()) as { session: FileBackupImportSessionInfo };
    metadataPartsUploaded = session.uploaded_part_indices.length;

    const partByIndex = new Map(validatedIndex.parts.map((p) => [p.part_index, p]));
    const failedPartErrors: string[] = [];

    for (const partIndex of session.missing_part_indices) {
      if (opts.signal?.aborted) {
        cancelled = true;
        break;
      }
      const desc = partByIndex.get(partIndex);
      if (!desc) {
        failedPartErrors.push(`part ${partIndex}: missing descriptor`);
        continue;
      }
      const partPath = join(srcDir, desc.filename);
      if (!existsSync(partPath)) {
        failedPartErrors.push(`${desc.filename}: file not found`);
        continue;
      }
      const rawBytes = readFileSync(partPath);
      const localSha = sha256Hex(rawBytes);
      if (rawBytes.byteLength !== desc.byte_length || localSha !== desc.sha256.toLowerCase()) {
        failedPartErrors.push(`${desc.filename}: local SHA-256/size mismatch`);
        continue;
      }
      const putPartRes = await fetchImpl(
        `${origin}/api/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/parts/${partIndex}`,
        {
          method: "PUT",
          headers: {
            ...headers,
            "content-type": "application/json; charset=utf-8",
            "content-length": String(rawBytes.byteLength),
          },
          body: rawBytes,
          signal: opts.signal,
        },
      );
      if (!putPartRes.ok) {
        const errBody = await readApiErrorBody(putPartRes);
        failedPartErrors.push(`${desc.filename}: HTTP ${putPartRes.status}${errBody.message ? ` (${errBody.message})` : ""}`);
        continue;
      }
      metadataPartsUploaded++;
    }

    if (cancelled || failedPartErrors.length > 0 || metadataPartsUploaded < metadataPartsTotal) {
      const counters: FilesRestoreCounters = {
        metadataPartsUploaded,
        metadataPartsTotal,
        foldersImported: 0,
        filesImported: 0,
        linksImported: 0,
        restored: 0,
        reused: 0,
        knownMissingSource: 0,
        missingLocal: 0,
        integrityMismatches: failedPartErrors.filter((e) => /sha-?256|size/i.test(e)).length,
        failedTransfers: failedPartErrors.filter((e) => !/sha-?256|size/i.test(e)).length,
        conflicts: 0,
        skippedLinks: 0,
        unverified: 0,
        cancelled,
        fatalError: !cancelled,
      };
      const evaluation = evaluateRestoreCompletion(counters);
      return {
        status: evaluation.status,
        issues: evaluation.issues,
        counters,
        formatVersion: 2,
        filesImported: 0,
        restored: 0,
        reused: 0,
        missing: 0,
        failed: failedPartErrors,
        conflicts: 0,
        details: {
          ...details,
          failedTransfers: failedPartErrors,
        },
      };
    }

    const commitRes = await fetchImpl(
      `${origin}/api/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/commit`,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: "{}",
        signal: opts.signal,
      },
    );
    if (!commitRes.ok) {
      const errBody = await readApiErrorBody(commitRes);
      throw new CliError(`Failed to commit multipart restore (HTTP ${commitRes.status}).`, errBody.message);
    }
    const committed = (await commitRes.json()) as { imported: ServerImportSummary };
    importedSummary = committed.imported;
    reused = importedSummary.versions_reused;
    details.conflicts = importedSummary.conflicts ?? [];
    details.skippedLinks = importedSummary.skipped_links ?? [];

    // Stream awaiting versions in bounded pages via /pending!
    if (!validatedIndex.metadata_only) {
      let pendingCursor: string | undefined;
      for (;;) {
        if (cancelled || opts.signal?.aborted) {
          cancelled = true;
          break;
        }
        const qs = pendingCursor ? `?cursor=${encodeURIComponent(pendingCursor)}&limit=500` : "?limit=500";
        const pendRes = await fetchImpl(
          `${origin}/api/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/pending${qs}`,
          { method: "GET", headers, signal: opts.signal },
        );
        if (!pendRes.ok) {
          const errBody = await readApiErrorBody(pendRes);
          throw new CliError(`Failed to fetch pending restore versions (HTTP ${pendRes.status}).`, errBody.message);
        }
        const page = (await pendRes.json()) as FileBackupImportPendingPage;
        for (const item of page.items) {
          if (cancelled || opts.signal?.aborted) {
            cancelled = true;
            break;
          }
          await uploadBinary(item.version_id, item.source_missing);
        }
        if (!page.has_more || !page.next_cursor) break;
        pendingCursor = page.next_cursor;
      }
    }
  } else {
    // Legacy v1 single-manifest restore path.
    const impRes = await fetchImpl(`${origin}/api/files/backup/import/manifest`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(manifestJson),
      signal: opts.signal,
    });
    if (!impRes.ok) {
      const errBody = await readApiErrorBody(impRes);
      throw new CliError(`Manifest import failed (HTTP ${impRes.status}).`, errBody.message);
    }
    const { imported } = (await impRes.json()) as { imported: ServerImportSummary };
    importedSummary = imported;
    metadataPartsUploaded = 1;
    reused = importedSummary.versions_reused;
    details.conflicts = importedSummary.conflicts ?? [];
    details.skippedLinks = importedSummary.skipped_links ?? [];

    const legacyObj = manifestJson as { metadata_only?: boolean; versions?: { id: string; state?: string }[]; missing_versions?: string[] };
    const knownMissingSet = new Set<string>([
      ...(importedSummary.known_missing_version_ids ?? []),
      ...(Array.isArray(legacyObj.missing_versions) ? legacyObj.missing_versions : []),
      ...(Array.isArray(legacyObj.versions) ? legacyObj.versions.filter((v) => v.state !== "ready").map((v) => v.id) : []),
    ]);

    if (!legacyObj.metadata_only) {
      for (const versionId of importedSummary.awaiting_version_ids) {
        if (cancelled || opts.signal?.aborted) {
          cancelled = true;
          break;
        }
        await uploadBinary(versionId, knownMissingSet.has(versionId));
      }
    }
  }

  const conflictsCount = importedSummary.conflicts_count ?? details.conflicts.length;
  const skippedLinksCount = importedSummary.skipped_links_count ?? details.skippedLinks.length;
  const counters: FilesRestoreCounters = {
    metadataPartsUploaded,
    metadataPartsTotal,
    foldersImported: importedSummary.folders_imported ?? 0,
    filesImported: importedSummary.files_imported,
    linksImported: importedSummary.links_imported ?? 0,
    restored,
    reused,
    knownMissingSource: details.knownMissingSource.length,
    missingLocal: details.missingLocal.length,
    integrityMismatches: details.integrityMismatches.length,
    failedTransfers: details.failedTransfers.length,
    conflicts: conflictsCount,
    skippedLinks: skippedLinksCount,
    unverified: details.unverified.length,
    cancelled,
  };
  const evaluation = evaluateRestoreCompletion(counters);
  const failed = [...details.integrityMismatches, ...details.failedTransfers];
  const missing = counters.missingLocal + counters.knownMissingSource;

  return {
    status: evaluation.status,
    issues: evaluation.issues,
    counters,
    formatVersion,
    filesImported: importedSummary.files_imported,
    restored,
    reused,
    missing,
    failed,
    conflicts: conflictsCount,
    details,
  };
}
