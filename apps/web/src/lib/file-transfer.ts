import {
  CSRF_HEADER,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_MANIFEST_FILENAME,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_LIMITS,
  startExportPinRenewal,
  canonicalPartRecordsJson,
  evaluateBackupCompletion,
  evaluateRestoreCompletion,
  fileBackupIndexSchema,
  fileBackupPartSchema,
  fileBackupPartFilename,
  manifestDigestInput,
  validateFileBackupIndexStructure,
  type ApiErrorBody,
  type BackupCompletionStatus,
  type BackupIssueCode,
  type FileBackupExportSessionInfo,
  type FileBackupImportPendingPage,
  type FileBackupImportSessionInfo,
  type FileBackupManifest,
  type FileBackupManifestIndex,
  type FileBackupPartDescriptor,
  type FileBackupVersion,
  type FileUploadCompleteResult,
  type FileUploadSession,
  type FilesBackupCounters,
  type FilesRestoreCounters,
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
  onNewKey?: (key: string) => void;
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

  const reserve = (key: string) => api<{ upload: FileUploadSession }>("/files/uploads", {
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

  let { upload } = await reserve(key);
  // Only a confirmed terminal state permits a new key. A lost response may hide a completed upload.
  if (upload.state === "failed" && upload.error_code === "FILES_REVISION_CONFLICT") {
    throw new ApiError(409, "CONFLICT", "File changed before replacement.", undefined, "FILES_REVISION_CONFLICT");
  }
  if (upload.state === "expired" || upload.state === "cancelled" || upload.state === "failed") {
    const fresh = crypto.randomUUID();
    opts.onNewKey?.(fresh);
    ({ upload } = await reserve(fresh));
  }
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
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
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

type BackupBinary = Pick<FileBackupVersion, "id" | "size_bytes" | "sha256">;

export interface CompleteFilesBackupResult {
  /** Original snapshot checksums for unresolved binaries, never the binary data. */
  pendingBinaries: BackupBinary[];
  mode: "directory" | "sequential" | "limit_exceeded";
  formatVersion: 1 | 2;
  status: BackupCompletionStatus;
  issues: BackupIssueCode[];
  counters: FilesBackupCounters;
  manifest: FileBackupManifest | FileBackupManifestIndex | null;
  index?: FileBackupManifestIndex;
  totalVersions: number;
  exportedCount: number;
  unverifiedVersions: string[];
  /** Combined known-missing + unexpected-missing IDs (backward-compatible). */
  missingVersions: string[];
  knownMissingSource: string[];
  unexpectedMissingR2: string[];
  integrityMismatches: { versionId: string; reason: string }[];
  /** Combined failed transfers + integrity mismatches (backward-compatible). */
  failedVersions: { versionId: string; reason: string }[];
  cancelled: boolean;
  exceedsBrowserLimit?: {
    totalBytes: number;
    maxBytes: number;
    fileCount: number;
    maxFiles: number;
  };
}

function sha256BytesHex(bytes: Uint8Array): string {
  const hasher = new StreamingSha256();
  hasher.update(bytes);
  return hasher.digestHex();
}

function sha256Utf8Hex(text: string): string {
  return sha256BytesHex(new TextEncoder().encode(text));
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
  return sha256BytesHex(new Uint8Array(await blob.arrayBuffer()));
}

function isIntegrityApiError(body: Partial<ApiErrorBody>): boolean {
  const reason = body.error?.reason;
  if (reason === "FILES_CHECKSUM_MISMATCH" || reason === "FILES_UPLOAD_SIZE_MISMATCH") return true;
  const msg = body.error?.message ?? "";
  return /sha-?256|checksum|size mismatch|byte count|does not match|exceeds.*size|ended early/i.test(msg);
}

/**
 * Bounded-memory complete Files backup export:
 * - Uses cursor-based v2 multipart metadata sessions (`POST /api/files/backup/export/sessions`),
 *   with automatic fallback to legacy v1 (`POST /api/files/backup/export`) if needed.
 * - Streams ONE part / ONE binary at a time — never accumulates all binaries in browser RAM.
 * - With a `directoryHandle` (File System Access API progressive enhancement): streams parts and
 *   binaries directly to disk with O(1) memory while computing incremental SHA-256.
 * - Without a `directoryHandle`: enforces conservative fallback browser limits (256 MiB / 50 files),
 *   downloads one verified file at a time releasing each Blob immediately, and directs larger libraries
 *   to the streaming local CLI (`npx create-talorys@latest backup-files`).
 * - Evaluates explicit `complete` / `partial` / `failed` semantics identical to the CLI.
 * - Always releases the server export pin on completion, cancellation, or error.
 */
export async function exportCompleteFilesBackup(opts: {
  directoryHandle?: DirectoryHandleLike | null;
  onNewDirectory?: (directory: DirectoryHandleLike, name: string) => void;
  retryFrom?: CompleteFilesBackupResult;
  onProgress?: (done: number, total: number, currentVersionId?: string) => void;
  onDownloadBlob?: (blob: Blob, filename: string) => void;
  signal?: AbortSignal;
  metadataOnly?: boolean;
  maxFallbackBytes?: number;
  maxFallbackFiles?: number;
  partMaxBytes?: number;
} = {}): Promise<CompleteFilesBackupResult> {
  const metadataOnly = opts.metadataOnly === true;
  const sessionOptions = metadataOnly ? { pin: false, metadata_only: true } : { pin: true };
  const previous = opts.retryFrom;
  // Browser directory handles cannot atomically replace a set of files. Isolate
  // subsequent snapshots, keeping targeted binary retries in the chosen snapshot.
  if (opts.directoryHandle && !previous) {
    for (const manifest of [FILE_BACKUP_MANIFEST_FILENAME, "manifest.json"]) {
      try {
        await opts.directoryHandle.getFileHandle(manifest);
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotFoundError") continue;
        throw error;
      }
      const name = `talorys-files-${crypto.randomUUID()}`;
      const directoryHandle = await opts.directoryHandle.getDirectoryHandle(name, { create: true });
      opts.onNewDirectory?.(directoryHandle, name);
      opts = { ...opts, directoryHandle };
      break;
    }
  }
  const downloadBlob = opts.onDownloadBlob ?? triggerBlobDownload;
  const maxFallbackBytes = opts.maxFallbackBytes ?? FILE_LIMITS.browserFallbackExportMaxBytes;
  const maxFallbackFiles = opts.maxFallbackFiles ?? FILE_LIMITS.browserFallbackExportMaxFiles;

  const knownMissingSource: string[] = [];
  const unexpectedMissingR2: string[] = [];
  const unverifiedVersions: string[] = [];
  const integrityMismatches: { versionId: string; reason: string }[] = [];
  const transferFailures: { versionId: string; reason: string }[] = [];
  let exportedCount = 0;
  let cancelled = false;
  let metadataPartsExported = 0;
  let metadataPartsTotal = 0;
  let pinId: string | undefined;
  let snapshotId: string | undefined;
  let formatVersion: 1 | 2 = 2;

  const downloadBinary = async (v: BackupBinary) => {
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
            const err = new Error(`Size mismatch while exporting ${filename}: expected ${v.size_bytes}, got ${observedBytes}.`);
            err.name = "IntegrityMismatchError";
            throw err;
          }
          if (v.sha256) {
            const digest = hasher.digestHex();
            if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
              const err = new Error(`Checksum mismatch while exporting version ${v.id}.`);
              err.name = "IntegrityMismatchError";
              throw err;
            }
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
          const err = new Error(`Size mismatch while exporting ${filename}: expected ${v.size_bytes}, got ${blob.size}.`);
          err.name = "IntegrityMismatchError";
          throw err;
        }
        if (v.sha256) {
          const digest = await computeBlobSha256Hex(blob);
          if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
            const err = new Error(`Checksum mismatch while exporting version ${v.id}.`);
            err.name = "IntegrityMismatchError";
            throw err;
          }
        }
        downloadBlob(blob, filename);
      }
      if (!v.sha256) unverifiedVersions.push(v.id);
      exportedCount++;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        cancelled = true;
        return;
      }
      if (err instanceof ApiError && (err.reason === "FILES_CONTENT_MISSING" || err.status === 404)) {
        unexpectedMissingR2.push(v.id);
      } else if (err instanceof Error && err.name === "IntegrityMismatchError") {
        integrityMismatches.push({ versionId: v.id, reason: err.message });
      } else {
        transferFailures.push({
          versionId: v.id,
          reason: err instanceof Error ? err.message : "Export error",
        });
      }
    }
  };

  async function transfer(manifest: FileBackupManifest | FileBackupManifestIndex, readyVersions: BackupBinary[]): Promise<CompleteFilesBackupResult> {
    const pendingBinaries: BackupBinary[] = [];
    const alreadyExported = exportedCount;
    for (let i = 0; i < readyVersions.length; i++) {
      if (cancelled || opts.signal?.aborted) {
        cancelled = true;
        break;
      }
      const v = readyVersions[i]!;
      const before = exportedCount;
      await downloadBinary(v);
      if (exportedCount === before) pendingBinaries.push(v);
      opts.onProgress?.(i + 1, readyVersions.length, v.id);
    }

    const counters: FilesBackupCounters = {
      metadataPartsExported,
      metadataPartsTotal,
      exported: exportedCount,
      reused: 0,
      knownMissingSource: knownMissingSource.length,
      unexpectedMissingR2: unexpectedMissingR2.length,
      integrityMismatches: integrityMismatches.length,
      failedTransfers: transferFailures.length,
      unverified: unverifiedVersions.length,
      cancelled,
    };
    const evaluation = evaluateBackupCompletion(counters);
    return {
      mode: opts.directoryHandle ? "directory" : "sequential",
      pendingBinaries,
      formatVersion: manifest.version === 2 ? 2 : 1,
      ...(manifest.version === 2 ? { index: manifest } : {}),
      status: evaluation.status,
      issues: evaluation.issues,
      counters,
      manifest,
      totalVersions: alreadyExported + readyVersions.length,
      exportedCount,
      unverifiedVersions,
      missingVersions: [...knownMissingSource, ...unexpectedMissingR2],
      knownMissingSource,
      unexpectedMissingR2,
      integrityMismatches,
      failedVersions: [...integrityMismatches, ...transferFailures],
      cancelled,
    };
  }

  // The initial export pin has been released. Fetch immutable versions by ID and
  // verify against the original manifest, even if the library has since changed.
  if (previous) {
    if (!previous.manifest || previous.cancelled || previous.mode !== (opts.directoryHandle ? "directory" : "sequential")) {
      throw new Error(i18nNow().t("settings.invalidJsonFile"));
    }
    metadataPartsExported = previous.counters.metadataPartsExported;
    metadataPartsTotal = previous.counters.metadataPartsTotal;
    exportedCount = previous.exportedCount;
    knownMissingSource.push(...previous.knownMissingSource);
    unverifiedVersions.push(...previous.unverifiedVersions);
    return transfer(previous.manifest, previous.pendingBinaries);
  }

  // Try v2 cursor-based multipart export session first; fall back to legacy v1 only on 404.
  let sessionInfo: FileBackupExportSessionInfo | null = null;
  let legacyManifest: FileBackupManifest | null = null;
  try {
    const startRes = await api<{ session: FileBackupExportSessionInfo }>("/files/backup/export/sessions", {
      method: "POST",
      body: { ...sessionOptions, ...(opts.partMaxBytes ? { part_max_bytes: opts.partMaxBytes } : {}) },
      signal: opts.signal,
    });
    sessionInfo = startRes.session;
    pinId = sessionInfo.pin_id;
    snapshotId = sessionInfo.snapshot_id;
    formatVersion = 2;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      legacyManifest = await api<FileBackupManifest>("/files/backup/export", {
        method: "POST",
        body: sessionOptions,
        signal: opts.signal,
      });
      pinId = legacyManifest.pin_id;
      snapshotId = legacyManifest.snapshot_id;
      formatVersion = 1;
    } else {
      throw err;
    }
  }

  const stopRenewal = pinId ? startExportPinRenewal(async (signal) => {
    try {
      await api(`/files/backup/pins/${encodeURIComponent(pinId!)}/renew`, { method: "POST", body: {}, signal });
      return 200;
    } catch (error) {
      if (error instanceof ApiError) return error.status;
      throw error;
    }
  }, opts.signal) : undefined;
  try {
    if (metadataOnly && !(sessionInfo ?? legacyManifest)?.metadata_only) {
      throw new Error(i18nNow().t("settings.invalidJsonFile"));
    }
    if (sessionInfo) {
      // Check browser fallback limits BEFORE streaming metadata/binaries when no directory handle is present.
      if (!opts.directoryHandle && !metadataOnly) {
        const totalBytes = sessionInfo.totals.total_binary_bytes;
        const fileCount = sessionInfo.totals.ready_versions;
        if (totalBytes > maxFallbackBytes || fileCount > maxFallbackFiles) {
          const counters: FilesBackupCounters = {
            metadataPartsExported: 0,
            metadataPartsTotal: 1,
            exported: 0,
            reused: 0,
            knownMissingSource: sessionInfo.totals.missing_versions,
            unexpectedMissingR2: 0,
            integrityMismatches: 0,
            failedTransfers: 0,
            unverified: 0,
            cancelled: false,
            fatalError: true,
          };
          const evaluation = evaluateBackupCompletion(counters);
          return {
            mode: "limit_exceeded",
            formatVersion: 2,
            status: evaluation.status,
            issues: evaluation.issues,
            counters,
            pendingBinaries: [],
            manifest: null,
            totalVersions: fileCount,
            exportedCount: 0,
            unverifiedVersions: [],
            missingVersions: [],
            knownMissingSource: [],
            unexpectedMissingR2: [],
            integrityMismatches: [],
            failedVersions: [],
            cancelled: false,
            exceedsBrowserLimit: {
              totalBytes,
              maxBytes: maxFallbackBytes,
              fileCount,
              maxFiles: maxFallbackFiles,
            },
          };
        }
      }

      const descriptors: FileBackupPartDescriptor[] = [];
      const readyVersions: BackupBinary[] = [];
      let cursor: string | null = sessionInfo.initial_cursor;

      for (;;) {
        if (opts.signal?.aborted) {
          cancelled = true;
          break;
        }
        const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const res = await fetchAuthenticatedResponse(
          `/files/backup/export/sessions/${encodeURIComponent(sessionInfo.snapshot_id)}/part${qs}`,
          opts.signal,
        );
        const rawBytes = new Uint8Array(await res.arrayBuffer());
        const actualSha = sha256BytesHex(rawBytes);
        const headerSha = res.headers.get("x-backup-part-sha256");
        if (headerSha && headerSha.toLowerCase() !== actualSha) {
          throw new Error("Backup metadata part failed SHA-256 verification.");
        }
        const part = fileBackupPartSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes)));
        const recordsSha = sha256Utf8Hex(canonicalPartRecordsJson(part.records));
        if (recordsSha !== part.records_sha256.toLowerCase()) {
          throw new Error(`Backup metadata part ${part.part_index} failed records_sha256 verification.`);
        }
        if (part.snapshot_id !== sessionInfo.snapshot_id || part.part_index !== descriptors.length + 1) {
          throw new Error("Metadata part does not match the current export session or expected part number.");
        }
        const filename = fileBackupPartFilename(part.part_index);
        if (opts.directoryHandle) {
          const fh = await opts.directoryHandle.getFileHandle(filename, { create: true });
          const ws = await fh.createWritable();
          try {
            await ws.write(rawBytes);
            await ws.close();
          } catch (writeErr) {
            await ws.abort?.(writeErr).catch(() => {});
            throw writeErr;
          }
        } else {
          downloadBlob(new Blob([rawBytes], { type: "application/json" }), filename);
        }
        descriptors.push({
          part_index: part.part_index,
          part_id: part.part_id,
          filename,
          byte_length: rawBytes.byteLength,
          sha256: actualSha,
          records_sha256: recordsSha,
          counts: part.counts,
        });
        for (const v of metadataOnly ? [] : part.records.versions) {
          if (v.state !== "ready") {
            knownMissingSource.push(v.id);
          } else {
            readyVersions.push({ id: v.id, size_bytes: v.size_bytes, sha256: v.sha256 });
          }
        }
        metadataPartsExported = descriptors.length;
        if (res.headers.get("x-backup-done") === "true") {
          metadataPartsTotal = descriptors.length;
          break;
        }
        cursor = res.headers.get("x-backup-next-cursor");
        if (!cursor) throw new Error("Backup export stream ended without next cursor.");
      }

      const index: FileBackupManifestIndex = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_MULTIPART_VERSION,
        multipart: true,
        snapshot_id: sessionInfo.snapshot_id,
        ...(sessionInfo.pin_id ? { pin_id: sessionInfo.pin_id } : {}),
        exported_at: sessionInfo.exported_at,
        app_version: sessionInfo.app_version,
        metadata_only: sessionInfo.metadata_only,
        part_max_bytes: sessionInfo.part_max_bytes,
        total_parts: Math.max(1, descriptors.length),
        totals: sessionInfo.totals,
        parts: descriptors,
        manifest_sha256: sha256Utf8Hex(manifestDigestInput(descriptors)),
      };

      if (!cancelled) {
        const error = validateFileBackupIndexStructure(index);
        if (error) throw new Error(error);
        const indexJson = JSON.stringify(index, null, 2);
        if (opts.directoryHandle) {
          const fh = await opts.directoryHandle.getFileHandle(FILE_BACKUP_MANIFEST_FILENAME, { create: true });
          const ws = await fh.createWritable();
          try {
            await ws.write(indexJson);
            await ws.close();
          } catch (writeErr) {
            await ws.abort?.(writeErr).catch(() => {});
            throw writeErr;
          }
        } else {
          downloadBlob(new Blob([indexJson], { type: "application/json" }), FILE_BACKUP_MANIFEST_FILENAME);
        }
      }

      metadataPartsTotal ||= descriptors.length;
      return await transfer(index, readyVersions);
    }

    // Legacy v1 single-manifest export fallback.
    const manifest = legacyManifest!;
    metadataPartsTotal = 1;
    const readyVersions = metadataOnly ? [] : manifest.versions.filter((v) => v.state === "ready");
    for (const v of metadataOnly ? [] : manifest.versions) {
      if (v.state !== "ready") knownMissingSource.push(v.id);
    }

    if (!opts.directoryHandle) {
      const totalBytes = readyVersions.reduce((sum, v) => sum + v.size_bytes, 0);
      if (totalBytes > maxFallbackBytes || readyVersions.length > maxFallbackFiles) {
        const counters: FilesBackupCounters = {
          metadataPartsExported: 0,
          metadataPartsTotal: 1,
          exported: 0,
          reused: 0,
          knownMissingSource: knownMissingSource.length,
          unexpectedMissingR2: 0,
          integrityMismatches: 0,
          failedTransfers: 0,
          unverified: 0,
          cancelled: false,
          fatalError: true,
        };
        const evaluation = evaluateBackupCompletion(counters);
        return {
          mode: "limit_exceeded",
          formatVersion: 1,
          status: evaluation.status,
          issues: evaluation.issues,
          counters,
          pendingBinaries: [],
          manifest,
          totalVersions: readyVersions.length,
          exportedCount: 0,
          unverifiedVersions: [],
          missingVersions: [...knownMissingSource],
          knownMissingSource,
          unexpectedMissingR2: [],
          integrityMismatches: [],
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
    if (opts.directoryHandle) {
      const fh = await opts.directoryHandle.getFileHandle(FILE_BACKUP_MANIFEST_FILENAME, { create: true });
      const ws = await fh.createWritable();
      await ws.write(manifestJson);
      await ws.close();
    } else {
      downloadBlob(new Blob([manifestJson], { type: "application/json" }), FILE_BACKUP_MANIFEST_FILENAME);
    }
    metadataPartsExported = 1;

    return await transfer(manifest, readyVersions);
  } finally {
    stopRenewal?.();
    if (pinId) {
      await api(`/files/backup/pins/${encodeURIComponent(pinId)}`, { method: "DELETE" }).catch(() => {});
    } else if (snapshotId && formatVersion === 2) {
      await api(`/files/backup/export/sessions/${encodeURIComponent(snapshotId)}`, { method: "DELETE" }).catch(() => {});
    }
  }
}

export interface ImportSummary {
  folders_imported?: number;
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary: number;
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

export interface CompleteFilesRestoreResult {
  formatVersion: 1 | 2;
  status: BackupCompletionStatus;
  issues: BackupIssueCode[];
  counters: FilesRestoreCounters;
  summary: ImportSummary;
  sessionId?: string;
  missingPartFiles?: { partIndex: number; filename: string }[];
  failedParts?: { partIndex: number; filename: string; reason: string }[];
  binaries_restored: number;
  binaries_reused: number;
  binaries_failed: string[];
  binaries_missing: number;
}

/**
 * Restores a complete Files backup (v2 multipart OR legacy v1 single-manifest), streaming one part
 * and one binary at a time. Supports retrying failed or missing metadata parts without restarting
 * the entire restore session, and evaluates explicit `complete` / `partial` / `failed` semantics.
 */
export async function importCompleteFilesBackup(
  manifestJson: unknown,
  binaryFiles: File[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
  opts: { partFiles?: File[] } = {},
): Promise<CompleteFilesRestoreResult> {
  const isMultipartV2 =
    typeof manifestJson === "object"
    && manifestJson !== null
    && (manifestJson as { version?: unknown; multipart?: unknown }).version === FILE_BACKUP_MULTIPART_VERSION
    && (manifestJson as { multipart?: unknown }).multipart === true;

  let formatVersion: 1 | 2 = isMultipartV2 ? 2 : 1;
  let imported: ImportSummary;
  let sessionId: string | undefined;
  let metadataPartsUploaded = 0;
  let metadataPartsTotal = 1;
  const pendingItems: { version_id: string; source_missing: boolean }[] = [];
  let metadataOnly = false;

  if (isMultipartV2) {
    const parsedIdx = fileBackupIndexSchema.safeParse(manifestJson);
    if (!parsedIdx.success) throw new Error(i18nNow().t("settings.invalidJsonFile"));
    const index = parsedIdx.data;
    const structErr = validateFileBackupIndexStructure(index);
    if (structErr) throw new Error(structErr);
    metadataOnly = index.metadata_only;
    metadataPartsTotal = index.total_parts;

    const { session } = await api<{ session: FileBackupImportSessionInfo }>("/files/backup/import/sessions", {
      method: "POST",
      body: index,
      signal,
    });
    sessionId = session.session_id;
    metadataPartsUploaded = session.uploaded_part_indices.length;

    // Locate part JSON files from explicit partFiles OR binaryFiles (when the user selected the whole backup folder).
    const partLookup = new Map<string, File>();
    for (const f of [...(opts.partFiles ?? []), ...binaryFiles]) {
      if (f.name.endsWith(".json") && !partLookup.has(f.name)) partLookup.set(f.name, f);
    }
    const partDescByIdx = new Map(index.parts.map((p) => [p.part_index, p]));
    const missingPartFiles: { partIndex: number; filename: string }[] = [];
    const failedParts: { partIndex: number; filename: string; reason: string }[] = [];
    let cancelledParts = false;

    for (const partIndex of session.missing_part_indices) {
      if (signal?.aborted) {
        cancelledParts = true;
        break;
      }
      const desc = partDescByIdx.get(partIndex);
      if (!desc) continue;
      const partFile = partLookup.get(desc.filename);
      if (!partFile) {
        missingPartFiles.push({ partIndex, filename: desc.filename });
        continue;
      }
      try {
        const res = await fetch(
          `/api/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/parts/${partIndex}`,
          {
            method: "PUT",
            credentials: "same-origin",
            headers: { [CSRF_HEADER]: "1", "content-type": "application/json; charset=utf-8" },
            body: partFile,
            signal,
          },
        );
        if (!res.ok) {
          if (res.status === 401) notifyUnauthorized();
          let errBody: Partial<ApiErrorBody> = {};
          try {
            errBody = (await res.json()) as ApiErrorBody;
          } catch {
            /* ignore */
          }
          failedParts.push({
            partIndex,
            filename: desc.filename,
            reason: errBody.error?.message ?? `HTTP ${res.status}`,
          });
        } else {
          metadataPartsUploaded++;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          cancelledParts = true;
          break;
        }
        failedParts.push({
          partIndex,
          filename: desc.filename,
          reason: err instanceof Error ? err.message : "Upload failed",
        });
      }
    }

    if (cancelledParts || missingPartFiles.length > 0 || failedParts.length > 0 || metadataPartsUploaded < metadataPartsTotal) {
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
        integrityMismatches: 0,
        failedTransfers: failedParts.length,
        conflicts: 0,
        skippedLinks: 0,
        unverified: 0,
        cancelled: cancelledParts,
        fatalError: !cancelledParts,
      };
      const evaluation = evaluateRestoreCompletion(counters);
      return {
        formatVersion: 2,
        status: evaluation.status,
        issues: evaluation.issues,
        counters,
        summary: {
          files_imported: 0,
          versions_reused: 0,
          versions_awaiting_binary: 0,
          awaiting_version_ids: [],
          conflicts: [],
        },
        sessionId,
        missingPartFiles,
        failedParts,
        binaries_restored: 0,
        binaries_reused: 0,
        binaries_failed: [],
        binaries_missing: 0,
      };
    }

    const committed = await api<{ imported: ImportSummary; session_id: string }>(
      `/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/commit`,
      { method: "POST", body: {}, signal },
    );
    imported = committed.imported;

    if (!metadataOnly) {
      let pendingCursor: string | undefined;
      for (;;) {
        const qs = pendingCursor ? `?cursor=${encodeURIComponent(pendingCursor)}&limit=500` : "?limit=500";
        const page = await api<FileBackupImportPendingPage>(
          `/files/backup/import/sessions/${encodeURIComponent(session.session_id)}/pending${qs}`,
          { method: "GET", signal },
        );
        for (const item of page.items) {
          pendingItems.push({ version_id: item.version_id, source_missing: item.source_missing });
        }
        if (!page.has_more || !page.next_cursor) break;
        pendingCursor = page.next_cursor;
      }
    }
  } else {
    formatVersion = 1;
    const { imported: v1Imported } = await api<{ imported: ImportSummary }>("/files/backup/import/manifest", {
      method: "POST",
      body: manifestJson,
      signal,
    });
    imported = v1Imported;
    metadataPartsUploaded = 1;
    if (!Array.isArray(imported.awaiting_version_ids)) throw new Error(i18nNow().t("common.somethingWentWrong"));
    const legacyObj = (typeof manifestJson === "object" && manifestJson !== null ? manifestJson : {}) as {
      metadata_only?: boolean;
      missing_versions?: string[];
      versions?: { id: string; state?: string }[];
    };
    metadataOnly = Boolean(legacyObj.metadata_only);
    const knownMissingSet = new Set<string>([
      ...(imported.known_missing_version_ids ?? []),
      ...(Array.isArray(legacyObj.missing_versions) ? legacyObj.missing_versions : []),
      ...(Array.isArray(legacyObj.versions) ? legacyObj.versions.filter((v) => v.state !== "ready").map((v) => v.id) : []),
    ]);
    const conflictIds = new Set(imported.conflicts.map((c) => c.version_id));
    if (!metadataOnly) {
      for (const vid of imported.awaiting_version_ids) {
        if (!conflictIds.has(vid)) {
          pendingItems.push({ version_id: vid, source_missing: knownMissingSet.has(vid) });
        }
      }
    }
  }

  const pendingMap = new Map(pendingItems.map((p) => [p.version_id, p]));
  const uuidRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.bin$/i;
  const matched = new Map<string, File>();
  for (const file of binaryFiles) {
    const id = uuidRe.exec(file.name)?.[1];
    if (id && pendingMap.has(id) && !matched.has(id)) matched.set(id, file);
  }

  let restored = 0;
  let reused = imported.versions_reused;
  const failed: string[] = [];
  let integrityMismatches = 0;
  let failedTransfers = 0;
  let unverified = 0;
  let cancelled = false;
  let completed = 0;

  for (const [versionId, file] of matched) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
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
        let errBody: Partial<ApiErrorBody> = {};
        try {
          errBody = (await res.json()) as ApiErrorBody;
        } catch {
          /* ignore */
        }
        if (isIntegrityApiError(errBody)) integrityMismatches++;
        else failedTransfers++;
        failed.push(file.name);
      } else {
        const { object } = (await res.json()) as { object: { version_id: string; reused: boolean; verified?: boolean } };
        if (object.version_id !== versionId || typeof object.reused !== "boolean") {
          failedTransfers++;
          failed.push(file.name);
        } else {
          pendingMap.delete(versionId);
          if (object.reused) reused++;
          else restored++;
          if (object.verified === false) unverified++;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        cancelled = true;
        break;
      }
      failedTransfers++;
      failed.push(file.name);
    }
    onProgress?.(++completed, matched.size);
  }

  // Classify remaining un-uploaded awaiting versions into knownMissingSource vs missingLocal (excluding already-failed uploads).
  const failedIds = new Set(failed.map((name) => uuidRe.exec(name)?.[1]).filter(Boolean));
  let knownMissingSource = 0;
  let missingLocal = 0;
  for (const item of pendingMap.values()) {
    if (failedIds.has(item.version_id)) continue;
    if (item.source_missing) knownMissingSource++;
    else missingLocal++;
  }

  const conflictsCount = imported.conflicts_count ?? imported.conflicts.length;
  const skippedLinksCount = imported.skipped_links_count ?? (Array.isArray(imported.skipped_links) ? imported.skipped_links.length : 0);

  const counters: FilesRestoreCounters = {
    metadataPartsUploaded,
    metadataPartsTotal,
    foldersImported: imported.folders_imported ?? 0,
    filesImported: imported.files_imported,
    linksImported: imported.links_imported ?? 0,
    restored,
    reused,
    knownMissingSource,
    missingLocal,
    integrityMismatches,
    failedTransfers,
    conflicts: conflictsCount,
    skippedLinks: skippedLinksCount,
    unverified,
    cancelled,
  };
  const evaluation = evaluateRestoreCompletion(counters);

  return {
    formatVersion,
    status: evaluation.status,
    issues: evaluation.issues,
    counters,
    summary: imported,
    ...(sessionId ? { sessionId } : {}),
    binaries_restored: restored,
    binaries_reused: reused,
    binaries_failed: failed,
    binaries_missing: pendingMap.size,
  };
}
