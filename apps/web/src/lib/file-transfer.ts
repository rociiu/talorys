import {
  CSRF_HEADER,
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

/** Fetches an authenticated file binary without caching in localStorage/IndexedDB/Cache API. */
export async function fetchAuthenticatedBinary(
  path: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; sha256: string | null }> {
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
  const sha256 = res.headers.get("x-content-sha256");
  const blob = await res.blob();
  return { blob, sha256 };
}

/** Downloads an authenticated file version and immediately revokes the ephemeral object URL. */
export async function triggerFileDownload(fileId: string, filename: string, versionId?: string): Promise<void> {
  const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
  const { blob } = await fetchAuthenticatedBinary(`/files/${encodeURIComponent(fileId)}/content${qs}`);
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

async function computeSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface CompleteFilesBackupBundle {
  manifest: FileBackupManifest;
  manifestBlob: Blob;
  objects: { versionId: string; filename: string; blob: Blob; verified: boolean }[];
}

/**
 * Exports the versioned Files manifest with an active export pin, streams every ready binary
 * with SHA-256 verification, and releases the export pin cleanly when done.
 */
export async function exportCompleteFilesBackup(
  opts: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<CompleteFilesBackupBundle> {
  const manifest = await api<FileBackupManifest>("/files/backup/manifest?pin=1", { signal: opts.signal });
  const pinId = manifest.pin_id;
  const readyVersions = manifest.versions.filter((v) => v.state === "ready");
  const objects: CompleteFilesBackupBundle["objects"] = [];

  try {
    for (let i = 0; i < readyVersions.length; i++) {
      const v = readyVersions[i]!;
      const qs = pinId ? `?pin_id=${encodeURIComponent(pinId)}` : "";
      const { blob } = await fetchAuthenticatedBinary(`/files/backup/objects/${encodeURIComponent(v.id)}${qs}`, opts.signal);
      let verified = true;
      if (v.sha256) {
        const digest = await computeSha256Hex(blob);
        if (digest.toLowerCase() !== v.sha256.toLowerCase()) {
          throw new Error(`Checksum mismatch while exporting version ${v.id}.`);
        }
      } else {
        verified = false;
      }
      objects.push({ versionId: v.id, filename: `${v.id}.bin`, blob, verified });
      opts.onProgress?.(i + 1, readyVersions.length);
    }
  } finally {
    if (pinId) {
      await api(`/files/backup/pins/${encodeURIComponent(pinId)}`, { method: "DELETE" }).catch(() => {});
    }
  }

  const manifestBlob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
  return { manifest, manifestBlob, objects };
}

interface ImportSummary {
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary: number;
  awaiting_version_ids: string[];
  conflicts: { version_id: string; reason: string }[];
}

/** Only upload versions the server staged for this manifest. */
export async function importCompleteFilesBackup(
  manifestJson: unknown,
  binaryFiles: File[],
  onProgress?: (done: number, total: number) => void,
) {
  const { imported } = await api<{ imported: ImportSummary }>("/files/backup/import/manifest", {
    method: "POST", body: manifestJson,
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
    try {
      const res = await fetch(`/api/files/backup/import/objects/${encodeURIComponent(versionId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { [CSRF_HEADER]: "1", "content-type": "application/octet-stream" },
        body: file,
      });
      if (!res.ok) {
        if (res.status === 401) notifyUnauthorized();
        failed.push(file.name);
      } else {
        const { object } = await res.json() as { object: { version_id: string; reused: boolean } };
        if (object.version_id !== versionId || typeof object.reused !== "boolean") {
          failed.push(file.name);
        } else {
          pending.delete(versionId);
          if (object.reused) reused++;
          else restored++;
        }
      }
    } catch {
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
