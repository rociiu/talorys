import {
  CSRF_HEADER,
  FILE_LIMITS,
  type ApiErrorBody,
  type FileBackupManifest,
  type FileUploadCompleteResult,
  type FileUploadSession,
} from "@talorys/shared";
import { api, ApiError, NetworkError, notifyUnauthorized } from "./api";
import { i18nNow } from "./i18n";

export function formatBytes(bytes: number, locale = "en"): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toLocaleString(locale, { maximumFractionDigits: 1 })} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toLocaleString(locale, { maximumFractionDigits: 1 })} MiB`;
  const gb = bytes / 1_000_000_000;
  return `${gb.toLocaleString(locale, { maximumFractionDigits: 2 })} GB`;
}

// ---------- Zero-dependency incremental SHA-256 (FIPS 180-4) for O(1)-memory streaming verification ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class StreamingSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buf = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private bufLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): void {
    let offset = 0;
    this.totalBytes += chunk.byteLength;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, chunk.byteLength);
      this.buf.set(chunk.subarray(0, take), this.bufLen);
      this.bufLen += take;
      offset += take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (offset + 64 <= chunk.byteLength) {
      this.compress(chunk, offset);
      offset += 64;
    }
    if (offset < chunk.byteLength) {
      this.buf.set(chunk.subarray(offset), 0);
      this.bufLen = chunk.byteLength - offset;
    }
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLenLo = (this.totalBytes << 3) >>> 0;
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
    const pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(padLen, bitLenHi, false);
    dv.setUint32(padLen + 4, bitLenLo, false);
    this.update(pad);

    let out = "";
    for (let i = 0; i < 8; i++) {
      out += this.h[i]!.toString(16).padStart(8, "0");
    }
    return out;
  }

  private compress(block: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((block[j]! << 24) | (block[j + 1]! << 16) | (block[j + 2]! << 8) | block[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = this.h[0]!;
    let b = this.h[1]!;
    let c = this.h[2]!;
    let d = this.h[3]!;
    let e = this.h[4]!;
    let f = this.h[5]!;
    let g = this.h[6]!;
    let h = this.h[7]!;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0]! + a) >>> 0;
    this.h[1] = (this.h[1]! + b) >>> 0;
    this.h[2] = (this.h[2]! + c) >>> 0;
    this.h[3] = (this.h[3]! + d) >>> 0;
    this.h[4] = (this.h[4]! + e) >>> 0;
    this.h[5] = (this.h[5]! + f) >>> 0;
    this.h[6] = (this.h[6]! + g) >>> 0;
    this.h[7] = (this.h[7]! + h) >>> 0;
  }
}

// ---------- Uploads ----------

function parseXhrError(xhr: XMLHttpRequest): ApiError {
  let body: Partial<ApiErrorBody> = {};
  try {
    body = JSON.parse(xhr.responseText) as ApiErrorBody;
  } catch {
    /* non-JSON response */
  }
  const status = xhr.status || 500;
  const code = body.error?.code ?? (status === 401 ? "UNAUTHORIZED" : "INTERNAL_ERROR");
  const message =
    body.error?.message
    ?? (status >= 500 ? i18nNow().t("common.temporarilyUnavailable") : i18nNow().t("common.requestFailed", { status }));
  return new ApiError(status, code, message, body.error?.details, body.error?.reason);
}

/**
 * Uploads raw file bytes via XMLHttpRequest for accurate progress events.
 * Does NOT set the forbidden Content-Length header (browser manages it automatically).
 */
export function putUploadContent(
  uploadId: string,
  file: Blob,
  opts: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ upload: FileUploadSession }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/files/uploads/${encodeURIComponent(uploadId)}/content`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader(CSRF_HEADER, "1");
    xhr.setRequestHeader("content-type", file.type || "application/octet-stream");

    const onAbort = () => xhr.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        reject(new DOMException("Upload cancelled", "AbortError"));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    };

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded, e.total);
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as { upload: FileUploadSession });
        } catch {
          reject(new NetworkError(i18nNow().t("common.connectionFailed")));
        }
        return;
      }
      if (xhr.status === 401) notifyUnauthorized();
      reject(parseXhrError(xhr));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new NetworkError(i18nNow().t("common.connectionFailed")));
    };

    xhr.onabort = () => {
      cleanup();
      reject(new DOMException("Upload cancelled", "AbortError"));
    };

    xhr.send(file);
  });
}

export interface ThreeStepUploadOptions {
  file: File;
  folderId?: string | null;
  replaceFileId?: string;
  expectedFileRevision?: number;
  requestExtraction?: boolean;
  acknowledgedAiProcessing?: boolean;
  idempotencyKey?: string;
  onProgress?: (pct: number) => void;
  onSession?: (uploadId: string) => void;
  signal?: AbortSignal;
}

/**
 * Runs the durable 3-step upload protocol (init -> raw binary PUT -> idempotent complete).
 * Reusing the same `idempotencyKey` safely recovers from lost responses or transient disconnects.
 */
export async function uploadFileThreeStep(opts: ThreeStepUploadOptions): Promise<FileUploadCompleteResult> {
  const key = opts.idempotencyKey ?? crypto.randomUUID();
  const mime = opts.file.type && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(opts.file.type)
    ? opts.file.type
    : "application/octet-stream";

  const { upload } = await api<{ upload: FileUploadSession }>("/files/uploads", {
    method: "POST",
    body: {
      idempotency_key: key,
      name: opts.file.name,
      size_bytes: opts.file.size,
      mime_type: mime,
      folder_id: opts.folderId ?? null,
      ...(opts.replaceFileId ? { replace_file_id: opts.replaceFileId, expected_file_revision: opts.expectedFileRevision } : {}),
      ...(opts.requestExtraction ? { request_extraction: true, acknowledged_ai_processing: !!opts.acknowledgedAiProcessing } : {}),
    },
    signal: opts.signal,
  });

  opts.onSession?.(upload.id);

  if (upload.state !== "stored" && upload.state !== "completed") {
    opts.onProgress?.(2);
    await putUploadContent(upload.id, opts.file, {
      signal: opts.signal,
      onProgress: (loaded, total) => {
        const pct = total > 0 ? Math.min(95, Math.max(2, Math.round((loaded / total) * 95))) : 50;
        opts.onProgress?.(pct);
      },
    });
  }

  opts.onProgress?.(98);
  const completed = await api<FileUploadCompleteResult>(`/files/uploads/${encodeURIComponent(upload.id)}/complete`, {
    method: "POST",
    body: {},
    signal: opts.signal,
  });
  opts.onProgress?.(100);
  return completed;
}

// ---------- Authenticated binary fetch & download ----------

async function fetchAuthenticatedResponse(path: string, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`/api${path}`, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { [CSRF_HEADER]: "1" },
    signal,
  }).catch((error: unknown) => {
    if (error instanceof TypeError) throw new NetworkError(i18nNow().t("common.connectionFailed"));
    throw error;
  });
  if (!res.ok) {
    if (res.status === 401) notifyUnauthorized();
    let body: Partial<ApiErrorBody> = {};
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      /* non-JSON */
    }
    throw new ApiError(
      res.status,
      body.error?.code ?? "INTERNAL_ERROR",
      body.error?.message ?? i18nNow().t("common.requestFailed", { status: res.status }),
      body.error?.details,
      body.error?.reason,
    );
  }
  return res;
}

/** Fetches an authenticated file binary without caching in localStorage/IndexedDB/Cache API. */
export async function fetchAuthenticatedBinary(
  path: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; sha256: string | null }> {
  const res = await fetchAuthenticatedResponse(path, signal);
  const sha256 = res.headers.get("x-content-sha256");
  const blob = await res.blob();
  return { blob, sha256 };
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
}

/** Downloads an authenticated file version and immediately revokes the ephemeral object URL. */
export async function triggerFileDownload(fileId: string, filename: string, versionId?: string): Promise<void> {
  const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
  const { blob } = await fetchAuthenticatedBinary(`/files/${encodeURIComponent(fileId)}/content${qs}`);
  triggerBlobDownload(blob, filename);
}

// ---------- Bounded-memory Complete Files Backup Export ----------

export interface WritableFileStreamLike {
  write(data: Uint8Array | Blob | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileHandleLike {
  createWritable(): Promise<WritableFileStreamLike>;
}

export interface DirectoryHandleLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry?(name: string): Promise<void>;
}

/** Progressive enhancement check for browsers that support writing directly to a user-chosen local folder. */
export function supportsDirectoryExport(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

export async function pickExportDirectory(): Promise<DirectoryHandleLike | null> {
  if (!supportsDirectoryExport()) return null;
  const picker = (window as unknown as {
    showDirectoryPicker: (opts?: { mode?: "readwrite" }) => Promise<DirectoryHandleLike>;
  }).showDirectoryPicker;
  try {
    return await picker({ mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

export interface CompleteFilesBackupResult {
  mode: "directory" | "sequential" | "limit_exceeded";
  manifest: FileBackupManifest;
  totalVersions: number;
  exportedCount: number;
  unverifiedVersions: string[];
  missingVersions: string[];
  failedVersions: { versionId: string; reason: string }[];
  cancelled: boolean;
  exceedsBrowserLimit?: {
    totalBytes: number;
    maxBytes: number;
    fileCount: number;
    maxFiles: number;
  };
}

async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  if (typeof blob.stream === "function") {
    const hasher = new StreamingSha256();
    const reader = blob.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) hasher.update(value);
    }
    return hasher.digestHex();
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const hasher = new StreamingSha256();
  hasher.update(bytes);
  return hasher.digestHex();
}

/**
 * Bounded-memory complete Files backup export:
 * - Creates a CSRF-protected pinned manifest via `POST /api/files/backup/export`.
 * - Streams ONE file at a time — never accumulates all binaries in browser RAM.
 * - With a `directoryHandle` (File System Access API progressive enhancement): streams chunks directly
 *   to disk with O(1) memory while computing incremental SHA-256.
 * - Without a `directoryHandle`: enforces conservative fallback browser limits (256 MiB / 50 files),
 *   downloads one verified file at a time releasing each Blob immediately, and directs larger libraries
 *   to the streaming local CLI (`npx create-talorys@latest backup-files`).
 * - Always releases the server export pin on completion, cancellation, or error.
 */
export async function exportCompleteFilesBackup(opts: {
  directoryHandle?: DirectoryHandleLike | null;
  onlyVersionIds?: readonly string[];
  onProgress?: (done: number, total: number, currentVersionId?: string) => void;
  onDownloadBlob?: (blob: Blob, filename: string) => void;
  signal?: AbortSignal;
  maxFallbackBytes?: number;
  maxFallbackFiles?: number;
} = {}): Promise<CompleteFilesBackupResult> {
  const manifest = await api<FileBackupManifest>("/files/backup/export", {
    method: "POST",
    body: { pin: true },
    signal: opts.signal,
  });
  const pinId = manifest.pin_id;
  const filterSet = opts.onlyVersionIds ? new Set(opts.onlyVersionIds) : null;
  const readyVersions = manifest.versions.filter(
    (v) => v.state === "ready" && (!filterSet || filterSet.has(v.id)),
  );
  const missingVersions = manifest.versions.filter((v) => v.state !== "ready").map((v) => v.id);
  const unverifiedVersions: string[] = [];
  const failedVersions: { versionId: string; reason: string }[] = [];
  let exportedCount = 0;
  let cancelled = false;

  const downloadBlob = opts.onDownloadBlob ?? triggerBlobDownload;
  const maxFallbackBytes = opts.maxFallbackBytes ?? FILE_LIMITS.browserFallbackExportMaxBytes;
  const maxFallbackFiles = opts.maxFallbackFiles ?? FILE_LIMITS.browserFallbackExportMaxFiles;

  try {
    // Without a streaming directory handle, refuse unbounded browser downloads cleanly instead of OOMing.
    if (!opts.directoryHandle) {
      const totalBytes = readyVersions.reduce((sum, v) => sum + v.size_bytes, 0);
      if (totalBytes > maxFallbackBytes || readyVersions.length > maxFallbackFiles) {
        return {
          mode: "limit_exceeded",
          manifest,
          totalVersions: readyVersions.length,
          exportedCount: 0,
          unverifiedVersions: [],
          missingVersions,
          failedVersions: [],
          cancelled: false,
          exceedsBrowserLimit: {
            totalBytes,
            maxBytes: maxFallbackBytes,
            fileCount: readyVersions.length,
            maxFiles: maxFallbackFiles,
          },
        };
      }
    }

    const manifestJson = JSON.stringify(manifest, null, 2);
    if (!filterSet) {
      if (opts.directoryHandle) {
        const fh = await opts.directoryHandle.getFileHandle("talorys-files-manifest.json", { create: true });
        const ws = await fh.createWritable();
        await ws.write(manifestJson);
        await ws.close();
      } else {
        downloadBlob(new Blob([manifestJson], { type: "application/json" }), "talorys-files-manifest.json");
      }
    }

    for (let i = 0; i < readyVersions.length; i++) {
      if (opts.signal?.aborted) {
        cancelled = true;
        break;
      }
      const v = readyVersions[i]!;
      const filename = `${v.id}.bin`;
      const qs = pinId ? `?pin_id=${encodeURIComponent(pinId)}` : "";

      try {
        const res = await fetchAuthenticatedResponse(`/files/backup/objects/${encodeURIComponent(v.id)}${qs}`, opts.signal);
        if (opts.directoryHandle) {
          const fh = await opts.directoryHandle.getFileHandle(filename, { create: true });
          const ws = await fh.createWritable();
          const hasher = new StreamingSha256();
          let observedBytes = 0;
          try {
            if (res.body) {
              const reader = res.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                observedBytes += value.byteLength;
                hasher.update(value);
                await ws.write(value);
              }
            } else {
              const buf = new Uint8Array(await res.arrayBuffer());
              observedBytes = buf.byteLength;
              hasher.update(buf);
              await ws.write(buf);
            }
            if (observedBytes !== v.size_bytes) {
              throw new Error(`Size mismatch while exporting ${filename}: expected ${v.size_bytes}, got ${observedBytes}.`);
            }
            if (v.sha256) {
              const digest = hasher.digestHex();
              if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
                throw new Error(`Checksum mismatch while exporting version ${v.id}.`);
              }
            } else {
              unverifiedVersions.push(v.id);
            }
            await ws.close();
          } catch (writeErr) {
            // Abort discards the staged write. Removing the entry could delete an earlier backup.
            await ws.abort?.(writeErr).catch(() => {});
            throw writeErr;
          }
        } else {
          // Sequential single-file download: verify and drop each Blob before fetching the next.
          const blob = await res.blob();
          if (blob.size !== v.size_bytes) {
            throw new Error(`Size mismatch while exporting ${filename}: expected ${v.size_bytes}, got ${blob.size}.`);
          }
          if (v.sha256) {
            const digest = await computeBlobSha256Hex(blob);
            if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
              throw new Error(`Checksum mismatch while exporting version ${v.id}.`);
            }
          } else {
            unverifiedVersions.push(v.id);
          }
          downloadBlob(blob, filename);
        }
        exportedCount++;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          cancelled = true;
          break;
        }
        if (err instanceof ApiError && err.reason === "FILES_CONTENT_MISSING") {
          missingVersions.push(v.id);
        } else {
          failedVersions.push({
            versionId: v.id,
            reason: err instanceof Error ? err.message : "Export error",
          });
        }
      }
      opts.onProgress?.(i + 1, readyVersions.length, v.id);
    }

    return {
      mode: opts.directoryHandle ? "directory" : "sequential",
      manifest,
      totalVersions: readyVersions.length,
      exportedCount,
      unverifiedVersions,
      missingVersions,
      failedVersions,
      cancelled,
    };
  } finally {
    if (pinId) {
      await api(`/files/backup/pins/${encodeURIComponent(pinId)}`, { method: "DELETE" }).catch(() => {});
    }
  }
}

interface ImportSummary {
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary: number;
  awaiting_version_ids: string[];
  unverified_version_ids?: string[];
  skipped_links?: number;
  conflicts: { version_id: string; reason: string }[];
}

/** Only upload versions the server staged for this manifest, streaming one file at a time. */
export async function importCompleteFilesBackup(
  manifestJson: unknown,
  binaryFiles: File[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
) {
  const { imported } = await api<{ imported: ImportSummary }>("/files/backup/import/manifest", {
    method: "POST",
    body: manifestJson,
    signal,
  });
  if (!Array.isArray(imported.awaiting_version_ids)) throw new Error(i18nNow().t("common.somethingWentWrong"));
  const pending = new Set(imported.awaiting_version_ids);
  for (const conflict of imported.conflicts) pending.delete(conflict.version_id);
  const uuidRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.bin$/i;
  const matched = new Map<string, File>();
  for (const file of binaryFiles) {
    const id = uuidRe.exec(file.name)?.[1];
    if (id && pending.has(id) && !matched.has(id)) matched.set(id, file);
  }

  let restored = 0;
  let reused = imported.versions_reused;
  const failed: string[] = [];
  let completed = 0;
  for (const [versionId, file] of matched) {
    if (signal?.aborted) break;
    try {
      const res = await fetch(`/api/files/backup/import/objects/${encodeURIComponent(versionId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { [CSRF_HEADER]: "1", "content-type": "application/octet-stream" },
        body: file,
        signal,
      });
      if (!res.ok) {
        if (res.status === 401) notifyUnauthorized();
        failed.push(file.name);
      } else {
        const { object } = (await res.json()) as { object: { version_id: string; reused: boolean } };
        if (object.version_id !== versionId || typeof object.reused !== "boolean") {
          failed.push(file.name);
        } else {
          pending.delete(versionId);
          if (object.reused) reused++;
          else restored++;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") break;
      failed.push(file.name);
    }
    onProgress?.(++completed, matched.size);
  }

  return {
    summary: imported,
    binaries_restored: restored,
    binaries_reused: reused,
    binaries_failed: failed,
    binaries_missing: pending.size,
  };
}
