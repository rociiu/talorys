import { FILE_LIMITS, fileBackupIndexSchema, manifestDigestInput } from "@talorys/shared";
import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/components/Markdown";
import {
  exportCompleteFilesBackup,
  uploadFileThreeStep,
  formatBytes,
  importCompleteFilesBackup,
  StreamingSha256,
  type DirectoryHandleLike,
} from "../src/lib/file-transfer";
import { fileKeys } from "../src/hooks/files";

const UUID = "11111111-1111-4111-8111-111111111111";

function sha256Node(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeMemoryDir() {
  const files = new Map<string, Uint8Array>();
  const removed: string[] = [];
  const handle: DirectoryHandleLike = {
    async getDirectoryHandle() {
      return makeMemoryDir().handle;
    },
    async getFileHandle(name, options) {
      if (!options?.create && !files.has(name)) throw new DOMException("Missing", "NotFoundError");
      return {
        async createWritable() {
          const chunks: Uint8Array[] = [];
          return {
            async write(data) {
              if (typeof data === "string") chunks.push(new TextEncoder().encode(data));
              else if (data instanceof Uint8Array) chunks.push(new Uint8Array(data));
              else chunks.push(new Uint8Array(await data.arrayBuffer()));
            },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const out = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                out.set(c, off);
                off += c.byteLength;
              }
              files.set(name, out);
            },
            async abort() {
              chunks.length = 0;
            },
          };
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
      removed.push(name);
    },
  };
  return { handle, files, removed };
}

describe("Files frontend utilities and Markdown integration", () => {
  it("formats byte sizes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MiB");
    expect(formatBytes(2_500_000_000)).toBe("2.5 GB");
  });

  it("computes exact FIPS 180-4 SHA-256 across multi-chunk streams", () => {
    for (const sample of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "hello world ".repeat(1000)]) {
      const bytes = new TextEncoder().encode(sample);
      const hasher = new StreamingSha256();
      // Feed in irregular chunk sizes to verify internal 64-byte block buffering!
      for (let i = 0; i < bytes.byteLength; i += 13) {
        hasher.update(bytes.subarray(i, i + 13));
      }
      expect(hasher.digestHex()).toBe(sha256Node(bytes));
    }
  });

  it("builds stable hierarchical query keys", () => {
    expect(fileKeys.capability).toEqual(["files", "capability"]);
    expect(fileKeys.detail(UUID)).toEqual(["files", "detail", UUID]);
    expect(fileKeys.entityFiles("task", "t1")).toEqual(["files", "entity", "task", "t1"]);
  });

  it("renders valid talorys-file:// links safely as internal Files routes", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(Markdown, { content: `See [Architecture Spec](talorys-file://${UUID}) for details.` }),
      ),
    );
    expect(html).toContain(`href="/files/${UUID}"`);
    expect(html).toContain("Architecture Spec");
    expect(html).not.toContain('target="_blank"');
  });

  it("strips dangerous URL protocols and malformed talorys-file:// links", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(Markdown, {
          content: [
            "[XSS](javascript:alert(1))",
            "[Data](data:text/html,<script>alert(1)</script>)",
            "[BadFile](talorys-file://../../etc/passwd)",
          ].join(" "),
        }),
      ),
    );
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("/etc/passwd");
  });
});

describe("Bounded-memory complete Files backup export & restore", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renews a long export through a slow binary and stops after releasing the pin", async () => {
    vi.useFakeTimers();
    try {
      const pin = crypto.randomUUID();
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const ttl = FILE_LIMITS.exportPinTtlMs;
      const renewals = vi.fn();
      let expires = Date.now() + ttl;
      let released = false;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.endsWith("/export/sessions")) return new Response(null, { status: 404 });
        if (url.endsWith("/export")) {
          return Response.json({
            version: 1, pin_id: pin, snapshot_id: pin,
            versions: ids.map((id) => ({ id, state: "ready", size_bytes: 1, sha256: sha256Node("a") })),
          });
        }
        if (url.endsWith(`/pins/${pin}/renew`) && init?.method === "POST") {
          renewals();
          expires = Date.now() + ttl;
          return Response.json({ pin_id: pin, expires_at: new Date(expires).toISOString() });
        }
        if (url.endsWith(`/pins/${pin}`) && init?.method === "DELETE") {
          released = true;
          return Response.json({ released: 2 });
        }
        if (Date.now() >= expires) return new Response(null, { status: 409 });
        if (url.includes(ids[0]!)) await vi.advanceTimersByTimeAsync(ttl + 1000);
        return new Response("a");
      });
      const result = await exportCompleteFilesBackup({ directoryHandle: makeMemoryDir().handle });
      expect(result.exportedCount).toBe(2);
      expect(released).toBe(true);
      expect(renewals).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(ttl);
      expect(renewals).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams multiple files to a directory handle with SHA-256 verification and releases pin", async () => {
    const [v1, v2] = [crypto.randomUUID(), crypto.randomUUID()];
    const pinId = crypto.randomUUID();
    const b1 = new TextEncoder().encode("File one streaming body");
    const b2 = new TextEncoder().encode("File two streaming body!");
    const dir = makeMemoryDir();
    let pinDeleted = false;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/files/backup/export" && method === "POST") {
        return Response.json({
          format: "talorys-files-manifest",
          version: 1,
          snapshot_id: "s1",
          pin_id: pinId,
          exported_at: "2026-06-01T00:00:00.000Z",
          metadata_only: false,
          folders: [],
          files: [],
          versions: [
            { id: v1, file_id: UUID, version_number: 1, size_bytes: b1.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(b1), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
            { id: v2, file_id: UUID, version_number: 2, size_bytes: b2.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(b2), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
          ],
          links: [],
          missing_versions: [],
          unverified_versions: [],
        });
      }
      if (url.includes(`/api/files/backup/objects/${v1}`)) return new Response(b1, { status: 200 });
      if (url.includes(`/api/files/backup/objects/${v2}`)) return new Response(b2, { status: 200 });
      if (url === `/api/files/backup/pins/${pinId}` && method === "DELETE") {
        pinDeleted = true;
        return Response.json({ released: 2 });
      }
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const progress: [number, number][] = [];
    const res = await exportCompleteFilesBackup({
      directoryHandle: dir.handle,
      onProgress: (d, t) => progress.push([d, t]),
    });

    expect(res.mode).toBe("directory");
    expect(res.exportedCount).toBe(2);
    expect(res.failedVersions).toEqual([]);
    expect(res.missingVersions).toEqual([]);
    expect(res.cancelled).toBe(false);
    expect(pinDeleted).toBe(true);
    expect(progress).toEqual([[1, 2], [2, 2]]);
    expect(dir.files.has("talorys-files-manifest.json")).toBe(true);
    expect(new TextDecoder().decode(dir.files.get(`${v1}.bin`)!)).toBe("File one streaming body");
    expect(new TextDecoder().decode(dir.files.get(`${v2}.bin`)!)).toBe("File two streaming body!");
  });

  it("enforces conservative fallback browser limits when directory handle is unavailable, and supports sequential downloads within limits", async () => {
    const v1 = crypto.randomUUID();
    const pinId = crypto.randomUUID();
    const b1 = new TextEncoder().encode("Small sequential file");
    let pinDeletes = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/files/backup/export" && method === "POST") {
        return Response.json({
          format: "talorys-files-manifest",
          version: 1,
          snapshot_id: "s-seq",
          pin_id: pinId,
          exported_at: "2026-06-01T00:00:00.000Z",
          metadata_only: false,
          folders: [],
          files: [],
          versions: [
            { id: v1, file_id: UUID, version_number: 1, size_bytes: b1.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(b1), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
          ],
          links: [],
          missing_versions: [],
          unverified_versions: [],
        });
      }
      if (url.includes(`/api/files/backup/objects/${v1}`)) return new Response(b1, { status: 200 });
      if (url === `/api/files/backup/pins/${pinId}` && method === "DELETE") {
        pinDeletes++;
        return Response.json({ released: 1 });
      }
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Over fallback limit -> returns mode: "limit_exceeded" and releases pin immediately without downloading!
    const overLimit = await exportCompleteFilesBackup({ maxFallbackBytes: 10 });
    expect(overLimit.mode).toBe("limit_exceeded");
    expect(overLimit.exceedsBrowserLimit?.totalBytes).toBe(b1.byteLength);
    expect(overLimit.exportedCount).toBe(0);
    expect(pinDeletes).toBe(1);

    // 2. Within fallback limit -> downloads manifest then one file sequentially, never accumulating an array.
    const downloadedNames: string[] = [];
    const seq = await exportCompleteFilesBackup({
      maxFallbackBytes: 1024,
      onDownloadBlob: (_blob, name) => downloadedNames.push(name),
    });
    expect(seq.mode).toBe("sequential");
    expect(seq.exportedCount).toBe(1);
    expect(downloadedNames).toEqual(["talorys-files-manifest.json", `${v1}.bin`]);
    expect(pinDeletes).toBe(2);
  });

  it("handles checksum mismatch, missing binary, network failure, cancellation, and partial retry while always releasing pins", async () => {
    const [vBadSha, vMissing, vNetFail] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const pinId = crypto.randomUUID();
    const goodBytes = new TextEncoder().encode("good bytes");
    const tamperedBytes = new TextEncoder().encode("evil bytes");
    const dir = makeMemoryDir();
    let pinDeletes = 0;
    dir.files.set(`${vBadSha}.bin`, goodBytes);
    let failNetOnce = true;
    let recovered = false;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/files/backup/export" && method === "POST") {
        return Response.json({
          format: "talorys-files-manifest",
          version: 1,
          snapshot_id: "s-err",
          pin_id: pinId,
          exported_at: "2026-06-01T00:00:00.000Z",
          metadata_only: false,
          folders: [],
          files: [],
          versions: [
            { id: vBadSha, file_id: UUID, version_number: 1, size_bytes: goodBytes.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(goodBytes), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
            { id: vMissing, file_id: UUID, version_number: 2, size_bytes: 10, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(goodBytes), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
            { id: vNetFail, file_id: UUID, version_number: 3, size_bytes: goodBytes.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(goodBytes), state: "ready", created_at: "2026-06-01T00:00:00.000Z" },
          ],
          links: [],
          missing_versions: [],
          unverified_versions: [],
        });
      }
      if (url.includes(`/api/files/backup/objects/${vBadSha}`)) return new Response(failNetOnce ? tamperedBytes : goodBytes, { status: 200 });
      if (url.includes(`/api/files/backup/objects/${vMissing}`)) {
        if (recovered) return new Response(goodBytes);
        return Response.json({ error: { code: "NOT_FOUND", message: "Missing", reason: "FILES_CONTENT_MISSING" } }, { status: 404 });
      }
      if (url.includes(`/api/files/backup/objects/${vNetFail}`)) {
        if (failNetOnce) {
          failNetOnce = false;
          throw new TypeError("Failed to fetch");
        }
        return new Response(goodBytes, { status: 200 });
      }
      if (url === `/api/files/backup/pins/${pinId}` && method === "DELETE") {
        pinDeletes++;
        return Response.json({ released: 3 });
      }
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await exportCompleteFilesBackup({ directoryHandle: dir.handle });
    expect(first.exportedCount).toBe(0);
    expect(first.missingVersions).toEqual([vMissing]);
    expect(first.failedVersions.map((f) => f.versionId)).toEqual([vBadSha, vNetFail]);
    expect(dir.removed).toEqual([]);
    expect(dir.files.get(`${vBadSha}.bin`)).toEqual(goodBytes);
    expect(pinDeletes).toBe(1);

    // A successful retry of two transfers cannot hide an unresolved R2 404.
    const retried = await exportCompleteFilesBackup({ directoryHandle: dir.handle, retryFrom: first });
    expect(retried.exportedCount).toBe(2);
    expect(retried.status).toBe("partial");
    expect(retried.missingVersions).toEqual([vMissing]);
    expect(dir.files.has(`${vMissing}.bin`)).toBe(false);
    recovered = true;
    const complete = await exportCompleteFilesBackup({ directoryHandle: dir.handle, retryFrom: retried });
    expect(complete.status).toBe("complete");
    expect(complete.exportedCount).toBe(3);
    expect(complete.manifest).toBe(first.manifest);
    expect(complete.pendingBinaries).toEqual([]);
    expect(pinDeletes).toBe(1);

    // Cancellation releases pin cleanly!
    const ctrl = new AbortController();
    ctrl.abort();
    const cancelled = await exportCompleteFilesBackup({ directoryHandle: dir.handle, signal: ctrl.signal }).catch(() => "aborted");
    expect(cancelled === "aborted" || (typeof cancelled === "object" && cancelled.cancelled)).toBe(true);
  });

  it("only counts newly restored versions and preserves failures and conflicts", async () => {
    const [ready, fresh, reused, failed, conflict, absent] = Array.from({ length: 6 }, () => crypto.randomUUID());
    const imported = {
      files_imported: 5,
      versions_reused: 1,
      versions_awaiting_binary: 4,
      awaiting_version_ids: [fresh, reused, failed, absent],
      conflicts: [{ version_id: conflict, reason: "immutable_version_collision" }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ imported }))
      .mockResolvedValueOnce(Response.json({ object: { version_id: fresh, reused: false } }))
      .mockResolvedValueOnce(Response.json({ object: { version_id: reused, reused: true } }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const binaries = [ready, fresh, fresh, conflict, reused, failed, crypto.randomUUID()]
      .map((id) => new File(["data"], `${id}.bin`));
    const result = await importCompleteFilesBackup({}, binaries);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({
      formatVersion: 1,
      status: "partial",
      summary: imported,
      binaries_restored: 1,
      binaries_reused: 2,
      binaries_failed: [`${failed}.bin`],
      binaries_missing: 2,
    });
    expect(result.counters.missingLocal).toBe(1);
    expect(result.counters.failedTransfers).toBe(1);
    expect(result.counters.conflicts).toBe(1);
  });

  it("supports multipart v2 streaming export and resumable per-part retry on restore in browser", async () => {
    const [v1, v2] = [crypto.randomUUID(), crypto.randomUUID()];
    const [f1, f2] = [crypto.randomUUID(), crypto.randomUUID()];
    const snapId = crypto.randomUUID();
    const sessId = crypto.randomUUID();
    const b1 = new TextEncoder().encode("Multipart web file 1");
    const b2 = new TextEncoder().encode("Multipart web file 2");
    const ts = "2026-06-01T00:00:00.000Z";
    const dir = makeMemoryDir();

    let metadataOnly = false;
    const makePart = (idx: number, fid: string, vid: string, bytes: Uint8Array) => {
      const records = {
        folders: [],
        files: [{ id: fid, folder_id: null, name: `f${idx}.txt`, description: "中文 🚀", favorite: false, current_version_id: vid, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
        versions: [{ id: vid, file_id: fid, version_number: 1, size_bytes: bytes.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Node(bytes), state: "ready", created_at: ts }],
        links: [],
      };
      const recordsSha = sha256Node(JSON.stringify(records));
      const obj = {
        format: "talorys-files-manifest-part",
        version: 2,
        snapshot_id: snapId,
        part_index: idx,
        part_id: `part-000${idx}`,
        exported_at: ts,
        app_version: "0.5.0",
        metadata_only: metadataOnly,
        records,
        counts: { folders: 0, files: 1, versions: 1, links: 0 },
        records_sha256: recordsSha,
      };
      const json = JSON.stringify(obj);
      const raw = new TextEncoder().encode(json);
      return { raw, sha: sha256Node(raw), recordsSha, filename: `talorys-files-manifest-part-000${idx}.json`, idx };
    };

    let p1 = makePart(1, f1, v1, b1);
    let p2 = makePart(2, f2, v2, b2);
    const uploadedParts = new Set<number>();
    let failPart2Once = true;
    let retryBinary = true;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/files/backup/export/sessions" && method === "POST") {
        return Response.json({
          session: {
            snapshot_id: snapId,
            pin_id: snapId,
            exported_at: ts,
            app_version: "0.5.0",
            metadata_only: metadataOnly,
            part_max_bytes: 4096,
            totals: { folders: 0, files: 2, versions: 2, ready_versions: 2, missing_versions: 0, unverified_versions: 0, links: 0, total_binary_bytes: b1.byteLength + b2.byteLength },
            initial_cursor: "c1",
            expires_at: "2026-06-01T02:00:00.000Z",
          },
        });
      }
      if (url.includes(`/api/files/backup/export/sessions/${snapId}/part?cursor=c1`)) {
        return new Response(p1.raw, {
          status: 200,
          headers: {
            "x-backup-part-index": "1",
            "x-backup-part-id": "part-0001",
            "x-backup-part-filename": p1.filename,
            "x-backup-part-sha256": p1.sha,
            "x-backup-done": "false",
            "x-backup-next-cursor": "c2",
          },
        });
      }
      if (url.includes(`/api/files/backup/export/sessions/${snapId}/part?cursor=c2`)) {
        return new Response(p2.raw, {
          status: 200,
          headers: {
            "x-backup-part-index": "2",
            "x-backup-part-id": "part-0002",
            "x-backup-part-filename": p2.filename,
            "x-backup-part-sha256": p2.sha,
            "x-backup-done": "true",
          },
        });
      }
      if (url.includes(`/api/files/backup/objects/${v1}`)) return new Response(b1, { status: 200 });
      if (url.includes(`/api/files/backup/objects/${v2}`)) {
        if (retryBinary) return new Response(null, { status: 404 });
        return new Response(b2, { status: 200 });
      }
      if (url === `/api/files/backup/pins/${snapId}` && method === "DELETE") return Response.json({ released: 2 });

      if (url === "/api/files/backup/import/sessions" && method === "POST") {
        const uploaded = [...uploadedParts].sort((a, b) => a - b);
        const missing = [1, 2].filter((n) => !uploadedParts.has(n));
        return Response.json({
          session: {
            session_id: sessId,
            snapshot_id: snapId,
            status: "staging",
            resumed: uploaded.length > 0,
            total_parts: 2,
            uploaded_part_indices: uploaded,
            missing_part_indices: missing,
            expires_at: "2026-06-01T06:00:00.000Z",
          },
        });
      }
      if (url.endsWith(`/api/files/backup/import/sessions/${sessId}/parts/1`) && method === "PUT") {
        uploadedParts.add(1);
        return Response.json({ part: { part_index: 1, already_uploaded: false, uploaded_parts: 1, total_parts: 2 } });
      }
      if (url.endsWith(`/api/files/backup/import/sessions/${sessId}/parts/2`) && method === "PUT") {
        if (failPart2Once) {
          failPart2Once = false;
          return Response.json({ error: { code: "SERVICE_UNAVAILABLE", message: "Part 2 transient error" } }, { status: 503 });
        }
        uploadedParts.add(2);
        return Response.json({ part: { part_index: 2, already_uploaded: false, uploaded_parts: 2, total_parts: 2 } });
      }
      if (url.endsWith(`/api/files/backup/import/sessions/${sessId}/commit`) && method === "POST") {
        return Response.json({
          session_id: sessId,
          imported: { files_imported: 2, versions_reused: 0, versions_awaiting_binary: 2, awaiting_version_ids: [v1, v2], conflicts: [], skipped_links: [] },
        });
      }
      if (url.includes(`/api/files/backup/import/sessions/${sessId}/pending`)) {
        return Response.json({
          items: [
            { version_id: v1, unverified: false, source_missing: false },
            { version_id: v2, unverified: false, source_missing: false },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (url.endsWith(`/api/files/backup/import/objects/${v1}`) && method === "PUT") {
        return Response.json({ object: { version_id: v1, reused: false, verified: true } });
      }
      if (url.endsWith(`/api/files/backup/import/objects/${v2}`) && method === "PUT") {
        return Response.json({ object: { version_id: v2, reused: false, verified: true } });
      }
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const limited = await exportCompleteFilesBackup({ maxFallbackFiles: 1 });
    expect(limited.mode).toBe("limit_exceeded");
    expect(limited.manifest).toBeNull();

    // 1. Export v2 multipart to directory
    const partial = await exportCompleteFilesBackup({ directoryHandle: dir.handle });
    expect(partial.status).toBe("partial");
    expect(partial.missingVersions).toEqual([v2]);
    retryBinary = false;
    const exp = await exportCompleteFilesBackup({ directoryHandle: dir.handle, retryFrom: partial });
    expect(exp.index).toBe(partial.index);
    expect(exp.formatVersion).toBe(2);
    expect(exp.status).toBe("complete");
    expect(exp.exportedCount).toBe(2);
    expect(dir.files.has("talorys-files-manifest.json")).toBe(true);
    expect(dir.files.has(p1.filename)).toBe(true);
    expect(dir.files.has(p2.filename)).toBe(true);

    // A failed refresh must not change the manifest, metadata or binaries of the earlier backup.
    const oldFiles = new Map(dir.files);
    const next = makeMemoryDir();
    dir.handle.getDirectoryHandle = vi.fn(async () => next.handle);
    const onNewDirectory = vi.fn();
    const previous = p1;
    p1 = makePart(1, f2, v2, b2);
    const originalSha = p2.sha;
    p2.sha = "0".repeat(64);
    await expect(exportCompleteFilesBackup({ directoryHandle: dir.handle, onNewDirectory })).rejects.toThrow("SHA-256");
    expect(onNewDirectory).toHaveBeenCalledWith(next.handle, expect.stringMatching(/^talorys-files-/));
    expect(next.files.get(p1.filename)).toEqual(p1.raw);
    expect(dir.files).toEqual(oldFiles);
    p1 = previous;
    p2.sha = originalSha;

    // 2. Import v2 multipart: part 2 fails once (session preserved!), retry uploads ONLY part 2 and succeeds completely!
    const indexJson = JSON.parse(new TextDecoder().decode(dir.files.get("talorys-files-manifest.json")!));
    const partFiles = [
      new File([new Uint8Array(dir.files.get(p1.filename)!)], p1.filename, { type: "application/json" }),
      new File([new Uint8Array(dir.files.get(p2.filename)!)], p2.filename, { type: "application/json" }),
    ];
    const binFiles = [
      new File([b1], `${v1}.bin`),
      new File([b2], `${v2}.bin`),
    ];

    const firstImp = await importCompleteFilesBackup(indexJson, binFiles, undefined, undefined, { partFiles });
    expect(firstImp.formatVersion).toBe(2);
    expect(firstImp.status).toBe("failed");
    expect(firstImp.failedParts).toHaveLength(1);
    expect(firstImp.failedParts![0]!.partIndex).toBe(2);
    expect(uploadedParts.has(1)).toBe(true);

    // Retry without restarting: part 1 already uploaded, uploads only part 2, commits, and uploads both binaries!
    const secondImp = await importCompleteFilesBackup(indexJson, binFiles, undefined, undefined, { partFiles });
    expect(secondImp.status).toBe("complete");
    expect(secondImp.binaries_restored).toBe(2);
    expect(secondImp.binaries_missing).toBe(0);

    // The over-limit alternative must request a real metadata snapshot, without fetching originals.
    fetchMock.mockClear();
    metadataOnly = true;
    p1 = makePart(1, f1, v1, b1);
    p2 = makePart(2, f2, v2, b2);
    const downloads = new Map<string, Blob>();
    const metadata = await exportCompleteFilesBackup({
      metadataOnly: true,
      maxFallbackFiles: 1,
      onDownloadBlob: (blob, name) => downloads.set(name, blob),
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ metadata_only: true, pin: false });
    expect(metadata.status).toBe("complete");
    expect([...downloads.keys()]).toEqual([p1.filename, p2.filename, "talorys-files-manifest.json"]);
    const index = fileBackupIndexSchema.parse(JSON.parse(await downloads.get("talorys-files-manifest.json")!.text()));
    expect(index.metadata_only).toBe(true);
    expect(index.manifest_sha256).toBe(sha256Node(manifestDigestInput(index.parts)));
    for (const part of index.parts) {
      expect(sha256Node(await downloads.get(part.filename)!.text())).toBe(part.sha256);
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/backup/objects/"))).toBe(false);
  });
});

describe("resuming a file upload", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["expired", "cancelled", "failed"])("rotates the key after a confirmed %s reservation", async (state) => {
    const onNewKey = vi.fn();
    const onSession = vi.fn();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ upload: { id: "old", state } }))
      .mockResolvedValueOnce(Response.json({ upload: { id: "new", state: "stored" } }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await uploadFileThreeStep({ file: new File(["a"], "a.txt"), idempotencyKey: UUID, onNewKey, onSession });
    const fresh = onNewKey.mock.calls[0]![0];
    expect(fresh).not.toBe(UUID);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).idempotency_key).toBe(fresh);
    expect(onSession.mock.calls).toEqual([["new"]]);
    expect(fetchMock.mock.calls[2]![0]).toBe("/api/files/uploads/new/complete");
  });

  it("replays the original key after a lost response and recovers completed bytes", async () => {
    const opts = { file: new File(["a"], "a.txt"), idempotencyKey: UUID, onNewKey: vi.fn() };
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ upload: { id: "old", state: "completed" } }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadFileThreeStep(opts)).rejects.toThrow();
    await uploadFileThreeStep(opts);
    expect(opts.onNewKey).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).idempotency_key).toBe(UUID);
    expect(fetchMock.mock.calls[2]![0]).toBe("/api/files/uploads/old/complete");
  });

  it("requires review after a replacement conflict", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      upload: { id: "old", state: "failed", error_code: "FILES_REVISION_CONFLICT" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadFileThreeStep({ file: new File(["a"], "a.txt"), replaceFileId: UUID, expectedFileRevision: 1 }))
      .rejects.toMatchObject({ status: 409, reason: "FILES_REVISION_CONFLICT" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
