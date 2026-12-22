import { createHash } from "node:crypto";
import {
  FILE_LIMITS,
  type FileUploadCompleteResult,
  type FileUploadSession,
  type FileUploadState,
  type fileUploadInitSchema,
} from "@talorys/shared";
import type { z } from "zod";
import { type Database, newId, now } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { allocateFileRevision, normalizeNameKey } from "../db/repositories/folders";
import { type FileRepository, presentVersion } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage } from "./storage";
import { classifyFileFormat, createVerifiedUploadStream, normalizeMime, originalObjectKey, sniffMime } from "./security";

export interface UploadRow {
  id: string;
  idempotency_key: string;
  fingerprint: string;
  target_file_id: string;
  version_id: string;
  replace_file_id: string | null;
  expected_file_revision: number | null;
  expected_size_bytes: number;
  declared_mime: string;
  original_name: string;
  folder_id: string | null;
  description: string;
  request_extraction: number;
  acknowledged_ai_processing: number;
  state: FileUploadState;
  current_attempt_id: string | null;
  reservation_bytes: number;
  committed_file_id: string | null;
  committed_version_id: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface AttemptRow {
  id: string;
  upload_id: string;
  object_key: string;
  claim_generation: number;
  state: "receiving" | "stored" | "committed" | "failed" | "cancelled" | "expired";
  reserved_bytes: number;
  observed_bytes: number | null;
  etag: string | null;
  sha256: string | null;
  detected_mime: string | null;
  lease_expires_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export type InitUploadInput = z.infer<typeof fileUploadInitSchema>;

function requestFingerprint(input: InitUploadInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        name: input.name.trim(),
        size_bytes: input.size_bytes,
        mime_type: normalizeMime(input.mime_type),
        folder_id: input.folder_id ?? null,
        replace_file_id: input.replace_file_id ?? null,
        expected_file_revision: input.expected_file_revision ?? null,
      }),
    )
    .digest("hex");
}

function presentUpload(row: UploadRow, attempt?: AttemptRow | null): FileUploadSession {
  return {
    id: row.id,
    state: row.state,
    name: row.original_name,
    expected_size_bytes: row.expected_size_bytes,
    declared_mime: row.declared_mime,
    folder_id: row.folder_id,
    replace_file_id: row.replace_file_id,
    expected_file_revision: row.expected_file_revision,
    observed_bytes: attempt?.observed_bytes ?? null,
    committed_file_id: row.committed_file_id,
    committed_version_id: row.committed_version_id,
    error_code: row.error_code,
    error_message: row.error_message,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export interface UploadServiceDeps {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
  isEnabled: () => boolean;
  onCleanupScheduled?: () => void;
  onRequestExtraction?: (fileId: string, versionId: string, acknowledgedAi: boolean) => string | null;
  getFileDetail: (fileId: string) => FileUploadCompleteResult["file"];
}

/**
 * Durable 3-step upload protocol (init -> PUT content -> complete) with idempotency,
 * distinct attempt keys, claim generation fencing, exact byte enforcement, and crash recovery.
 * Never holds a SQLite transaction across an `await`.
 */
export class FileUploadService {
  constructor(private readonly deps: UploadServiceDeps) {}

  private requireWritableStorage(): FileStorage {
    const storage = this.deps.getStorage();
    if (!storage) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured for this deployment.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (!this.deps.isEnabled()) {
      throw new AppError("FORBIDDEN", "New file uploads are currently disabled in Settings.", undefined, undefined, "FILES_DISABLED");
    }
    return storage;
  }

  private getRow(id: string): UploadRow | null {
    return this.deps.db.one<UploadRow>(`SELECT * FROM tal_file_uploads WHERE id = ?`, id);
  }

  private getAttempt(id: string | null): AttemptRow | null {
    if (!id) return null;
    return this.deps.db.one<AttemptRow>(`SELECT * FROM tal_file_upload_attempts WHERE id = ?`, id);
  }

  get(id: string): FileUploadSession {
    const row = this.getRow(id);
    if (!row) throw new NotFoundError("Upload session not found.");
    return presentUpload(row, this.getAttempt(row.current_attempt_id));
  }

  /** Step 1: Validate metadata, check idempotency, reserve bytes atomically, persist upload record. */
  init(input: InitUploadInput): FileUploadSession {
    this.requireWritableStorage();
    const fp = requestFingerprint(input);

    return this.deps.db.transaction(() => {
      // Sweep expired reservations first so stale slots do not block legitimate uploads.
      this.expireStaleInternal();

      const existing = this.deps.db.one<UploadRow>(`SELECT * FROM tal_file_uploads WHERE idempotency_key = ?`, input.idempotency_key);
      if (existing) {
        if (existing.fingerprint !== fp) {
          throw new AppError(
            "CONFLICT",
            "This idempotency key was already used for a different upload request.",
            undefined,
            undefined,
            "FILES_IDEMPOTENCY_CONFLICT",
          );
        }
        return presentUpload(existing, this.getAttempt(existing.current_attempt_id));
      }

      if (input.folder_id) {
        if (!this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, input.folder_id)) {
          throw new ValidationError("Destination folder does not exist.");
        }
      }

      let targetFileId = newId();
      if (input.replace_file_id) {
        const target = this.deps.files.requireRow(input.replace_file_id);
        if (target.state !== "active" && target.state !== "missing") {
          throw new AppError("CONFLICT", "Only active files can be replaced with a new version.", undefined, undefined, "FILES_REVISION_CONFLICT");
        }
        if (target.revision !== input.expected_file_revision) {
          throw new AppError("CONFLICT", "This file changed elsewhere.", undefined, undefined, "FILES_REVISION_CONFLICT");
        }
        targetFileId = target.id;
      }

      this.deps.quota.reserveUpload(input.size_bytes, { isReplacement: !!input.replace_file_id });

      const ts = now();
      const id = newId();
      const versionId = newId();
      const expiresAt = new Date(Date.parse(ts) + FILE_LIMITS.uploadTtlMs).toISOString();
      const declaredMime = normalizeMime(input.mime_type);

      this.deps.db.run(
        `INSERT INTO tal_file_uploads (
          id, idempotency_key, fingerprint, target_file_id, version_id, replace_file_id, expected_file_revision,
          expected_size_bytes, declared_mime, original_name, folder_id, description,
          request_extraction, acknowledged_ai_processing, state, reservation_bytes, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
        id,
        input.idempotency_key,
        fp,
        targetFileId,
        versionId,
        input.replace_file_id ?? null,
        input.expected_file_revision ?? null,
        input.size_bytes,
        declaredMime,
        input.name.trim(),
        input.folder_id ?? null,
        input.description ?? "",
        input.request_extraction ? 1 : 0,
        input.acknowledged_ai_processing ? 1 : 0,
        input.size_bytes,
        expiresAt,
        ts,
        ts,
      );

      return presentUpload(this.getRow(id)!);
    });
  }

  /**
   * Step 2: Stream raw binary bytes into a unique immutable attempt key.
   * Claims an attempt generation BEFORE awaiting R2; never holds a DB transaction across async I/O.
   */
  async transferContent(
    uploadId: string,
    body: ReadableStream<Uint8Array> | null,
    opts: { contentLengthHeader?: string | null; isSessionValid?: () => Promise<boolean> | boolean } = {},
  ): Promise<FileUploadSession> {
    const storage = this.requireWritableStorage();

    // Validate Content-Length header early when present, while still enforcing exact stream bytes below.
    if (opts.contentLengthHeader) {
      const parsedLen = Number(opts.contentLengthHeader);
      if (!Number.isInteger(parsedLen) || parsedLen < 0) {
        throw new ValidationError("Invalid Content-Length header.", undefined, "FILES_UPLOAD_SIZE_MISMATCH");
      }
      const pre = this.getRow(uploadId);
      if (pre && parsedLen > pre.expected_size_bytes) {
        throw new AppError(
          "PAYLOAD_TOO_LARGE",
          `Content-Length (${parsedLen}) exceeds declared upload size (${pre.expected_size_bytes}).`,
          { expected_bytes: pre.expected_size_bytes, observed_bytes: parsedLen },
          undefined,
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }
      if (pre && parsedLen < pre.expected_size_bytes) {
        throw new ValidationError(
          `Content-Length (${parsedLen}) does not match declared upload size (${pre.expected_size_bytes}).`,
          { expected_bytes: pre.expected_size_bytes, observed_bytes: parsedLen },
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }
    }

    // Claim attempt atomically before awaiting storage.
    const claimed = this.deps.db.transaction(() => {
      const upload = this.getRow(uploadId);
      if (!upload) throw new NotFoundError("Upload session not found.");
      const ts = now();
      if (upload.state === "completed") {
        return { alreadyDone: true as const, upload, attempt: this.getAttempt(upload.current_attempt_id) };
      }
      if (upload.state === "cancelled" || upload.state === "expired") {
        throw new AppError("CONFLICT", "This upload session is no longer active.", undefined, undefined, "FILES_UPLOAD_EXPIRED");
      }
      if (upload.expires_at <= ts) {
        this.expireUploadRow(upload);
        throw new AppError("CONFLICT", "This upload session has expired. Start a new upload.", undefined, undefined, "FILES_UPLOAD_EXPIRED");
      }
      if (upload.state === "receiving") {
        const cur = this.getAttempt(upload.current_attempt_id);
        if (cur && cur.state === "receiving" && cur.lease_expires_at > ts) {
          throw new AppError("CONFLICT", "This upload is already transferring.", undefined, undefined, "FILES_UPLOAD_IN_PROGRESS");
        }
        // Expired attempt lease: mark previous attempt expired and enqueue defensive cleanup tombstone!
        if (cur) {
          this.deps.db.run(
            `UPDATE tal_file_upload_attempts SET state = 'expired', updated_at = ? WHERE id = ?`,
            ts,
            cur.id,
          );
          this.deps.jobs.enqueueCleanup(cur.object_key, "expired_attempt", upload.expected_size_bytes);
          this.deps.quota.releaseReservation(0, upload.expected_size_bytes);
        }
      }
      if (upload.state === "stored") {
        // Content already verified in R2; allow idempotent retry to proceed directly to complete.
        return { alreadyDone: true as const, upload, attempt: this.getAttempt(upload.current_attempt_id) };
      }

      const nextGen =
        (this.deps.db.one<{ g: number | null }>(`SELECT max(claim_generation) AS g FROM tal_file_upload_attempts WHERE upload_id = ?`, upload.id)?.g ?? 0) + 1;
      const attemptId = newId();
      const objectKey = originalObjectKey(storage.installationId, upload.target_file_id, upload.version_id, attemptId);
      const leaseExpires = new Date(Date.parse(ts) + FILE_LIMITS.attemptLeaseMs).toISOString();

      this.deps.db.run(
        `INSERT INTO tal_file_upload_attempts (
          id, upload_id, object_key, claim_generation, state, reserved_bytes, lease_expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'receiving', ?, ?, ?, ?)`,
        attemptId,
        upload.id,
        objectKey,
        nextGen,
        upload.expected_size_bytes,
        leaseExpires,
        ts,
        ts,
      );
      this.deps.db.run(
        `UPDATE tal_file_uploads SET state = 'receiving', current_attempt_id = ?, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?`,
        attemptId,
        ts,
        upload.id,
      );
      return {
        alreadyDone: false as const,
        upload: this.getRow(upload.id)!,
        attempt: this.getAttempt(attemptId)!,
      };
    });

    if (claimed.alreadyDone) {
      return presentUpload(claimed.upload, claimed.attempt);
    }

    const { upload, attempt } = claimed;
    this.deps.quota.recordOp("class_a", 1);

    // Stream directly through verified known-length wrapper into R2 (no arrayBuffer / full buffering).
    const verified = createVerifiedUploadStream(body, upload.expected_size_bytes, FILE_LIMITS.maxOriginalBytes);

    try {
      const [storedMeta, inspect] = await Promise.all([
        storage.put(attempt.object_key, verified.readable, {
          contentType: upload.declared_mime,
          onlyIfAbsent: true,
        }),
        verified.done,
      ]);

      if (storedMeta.size !== upload.expected_size_bytes) {
        throw new ValidationError(
          `Stored byte count (${storedMeta.size}) did not match declared size (${upload.expected_size_bytes}).`,
          undefined,
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }

      // Re-check session validity in case the owner signed out mid-transfer.
      if (opts.isSessionValid && !(await opts.isSessionValid())) {
        throw new AppError("UNAUTHORIZED", "Session was revoked during upload.");
      }

      const detectedMime = sniffMime(inspect.prefix, upload.declared_mime, upload.original_name);
      this.deps.quota.recordStorageOk();

      // Persist stored state ONLY if this attempt is still the active fenced generation!
      const fenced = this.deps.db.transaction(() => {
        const curUpload = this.getRow(upload.id);
        const curAttempt = this.getAttempt(attempt.id);
        const ts = now();
        if (
          !curUpload
          || !curAttempt
          || curUpload.current_attempt_id !== attempt.id
          || curUpload.state !== "receiving"
          || curAttempt.state !== "receiving"
        ) {
          // Superseded or cancelled while in flight: enqueue cleanup for this late physical object!
          this.deps.db.run(
            `UPDATE tal_file_upload_attempts SET state = 'expired', observed_bytes = ?, etag = ?, sha256 = ?, updated_at = ? WHERE id = ?`,
            inspect.observedBytes,
            storedMeta.etag,
            inspect.sha256,
            ts,
            attempt.id,
          );
          this.deps.jobs.enqueueCleanup(attempt.object_key, "late_superseded_attempt", inspect.observedBytes);
          this.deps.quota.releaseReservation(0, inspect.observedBytes);
          return { won: false as const, upload: curUpload };
        }
        this.deps.db.run(
          `UPDATE tal_file_upload_attempts
           SET state = 'stored', observed_bytes = ?, etag = ?, sha256 = ?, detected_mime = ?, updated_at = ?
           WHERE id = ?`,
          inspect.observedBytes,
          storedMeta.etag,
          inspect.sha256,
          detectedMime,
          ts,
          attempt.id,
        );
        this.deps.db.run(
          `UPDATE tal_file_uploads SET state = 'stored', updated_at = ? WHERE id = ?`,
          ts,
          upload.id,
        );
        return { won: true as const, upload: this.getRow(upload.id)!, attempt: this.getAttempt(attempt.id)! };
      });

      if (!fenced.won) {
        this.deps.onCleanupScheduled?.();
        throw new AppError("CONFLICT", "Upload attempt was cancelled or superseded.", undefined, undefined, "FILES_UPLOAD_EXPIRED");
      }
      return presentUpload(fenced.upload, fenced.attempt);
    } catch (error) {
      const isApp = error instanceof AppError;
      if (!isApp) this.deps.quota.recordStorageDegraded();
      const message = isApp ? error.message : "Failed to store uploaded content.";
      const code = isApp ? (error.reason ?? error.code) : "STORAGE_WRITE_FAILED";

      this.deps.db.transaction(() => {
        const ts = now();
        this.deps.db.run(
          `UPDATE tal_file_upload_attempts SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND state = 'receiving'`,
          message.slice(0, 240),
          ts,
          attempt.id,
        );
        // Always record cleanup tombstone for any failed/uncertain attempt key in case R2 actually persisted it.
        this.deps.jobs.enqueueCleanup(attempt.object_key, "failed_attempt", upload.expected_size_bytes);
        this.deps.quota.releaseReservation(0, upload.expected_size_bytes);
        // Keep upload session retryable (or mark failed if size mismatch / unauthorized).
        const terminal = error instanceof AppError && (error.code === "UNAUTHORIZED" || error.reason === "FILES_UPLOAD_SIZE_MISMATCH");
        const cur = this.getRow(upload.id);
        if (cur && cur.current_attempt_id === attempt.id && cur.state === "receiving") {
          if (terminal) {
            this.deps.db.run(
              `UPDATE tal_file_uploads SET state = 'failed', reservation_bytes = 0, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`,
              code,
              message.slice(0, 240),
              ts,
              upload.id,
            );
            this.deps.quota.releaseReservation(cur.reservation_bytes, 0);
          } else {
            this.deps.db.run(
              `UPDATE tal_file_uploads SET state = 'reserved', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`,
              code,
              message.slice(0, 240),
              ts,
              upload.id,
            );
          }
        }
      });
      this.deps.onCleanupScheduled?.();
      if (isApp) throw error;
      throw new AppError("SERVICE_UNAVAILABLE", "Storage transfer failed. You can retry the upload.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
    }
  }

  /**
   * Step 3: Idempotently verify object via HEAD and commit file + immutable version + quota in one SQLite transaction.
   */
  async complete(uploadId: string): Promise<FileUploadCompleteResult> {
    const upload = this.getRow(uploadId);
    if (!upload) throw new NotFoundError("Upload session not found.");

    // Idempotent replay: already completed upload returns the exact original file & version.
    if (upload.state === "completed" && upload.committed_file_id && upload.committed_version_id) {
      const file = this.deps.getFileDetail(upload.committed_file_id);
      const verRow = this.deps.files.getVersionRow(upload.committed_version_id);
      if (!verRow) throw new NotFoundError("Committed version no longer exists.");
      return {
        upload: presentUpload(upload, this.getAttempt(upload.current_attempt_id)),
        file,
        version: presentVersion(verRow, file.current_version_id),
        extraction_job_id: null,
      };
    }

    const storage = this.requireWritableStorage();
    if (upload.state !== "stored") {
      throw new AppError(
        "CONFLICT",
        upload.state === "receiving"
          ? "Upload transfer is still in progress."
          : "Upload content has not been stored yet.",
        { state: upload.state },
        undefined,
        upload.state === "receiving" ? "FILES_UPLOAD_IN_PROGRESS" : "FILES_UPLOAD_EXPIRED",
      );
    }
    const attempt = this.getAttempt(upload.current_attempt_id);
    if (!attempt || attempt.state !== "stored") {
      throw new AppError("CONFLICT", "No verified upload attempt found to complete.", undefined, undefined, "FILES_UPLOAD_EXPIRED");
    }

    // Verify physical object exists in R2 with expected size before committing SQLite metadata.
    this.deps.quota.recordOp("class_b", 1);
    let headMeta: Awaited<ReturnType<FileStorage["head"]>>;
    try {
      headMeta = await storage.head(attempt.object_key);
    } catch {
      this.deps.quota.recordStorageDegraded();
      throw new AppError("SERVICE_UNAVAILABLE", "Could not verify uploaded object in storage.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
    }
    if (!headMeta || headMeta.size !== upload.expected_size_bytes) {
      throw new AppError("CONFLICT", "Uploaded object is missing or incomplete in storage.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    this.deps.quota.recordStorageOk();

    // Commit version, file (create or replace), quota, and upload completion in ONE SQLite transaction.
    const committed = this.deps.db.transaction(() => {
      const curUpload = this.getRow(uploadId);
      if (!curUpload) throw new NotFoundError("Upload session not found.");
      if (curUpload.state === "completed" && curUpload.committed_file_id && curUpload.committed_version_id) {
        return { replay: true as const, fileId: curUpload.committed_file_id, versionId: curUpload.committed_version_id };
      }
      if (curUpload.state !== "stored" || curUpload.current_attempt_id !== attempt.id) {
        throw new AppError("CONFLICT", "Upload state changed before completion.", undefined, undefined, "FILES_UPLOAD_EXPIRED");
      }

      const ts = now();
      const detectedMime = attempt.detected_mime ?? curUpload.declared_mime;
      const policy = classifyFileFormat(detectedMime, curUpload.declared_mime);
      const etag = headMeta.etag ?? attempt.etag;
      const sha256 = attempt.sha256;

      if (curUpload.replace_file_id) {
        const existing = this.deps.files.getRow(curUpload.replace_file_id);
        if (
          !existing
          || (existing.state !== "active" && existing.state !== "missing")
          || existing.revision !== curUpload.expected_file_revision
        ) {
          // Stale replacement: fail upload, release reservation, and queue orphan physical cleanup.
          this.deps.db.run(
            `UPDATE tal_file_upload_attempts SET state = 'failed', last_error = 'Stale file revision on replace', updated_at = ? WHERE id = ?`,
            ts,
            attempt.id,
          );
          this.deps.db.run(
            `UPDATE tal_file_uploads SET state = 'failed', reservation_bytes = 0, error_code = 'FILES_REVISION_CONFLICT', error_message = 'File changed before replacement completed', updated_at = ? WHERE id = ?`,
            ts,
            curUpload.id,
          );
          this.deps.jobs.enqueueCleanup(attempt.object_key, "stale_replacement", headMeta.size);
          this.deps.quota.releaseReservation(curUpload.reservation_bytes, headMeta.size);
          return { conflict: true as const };
        }
        const versionNum = this.deps.files.nextVersionNumber(existing.id);
        const rev = allocateFileRevision(this.deps.db);
        this.deps.db.run(
          `INSERT INTO tal_file_versions (
            id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
          curUpload.version_id,
          existing.id,
          versionNum,
          attempt.object_key,
          headMeta.size,
          curUpload.declared_mime,
          detectedMime,
          etag,
          sha256,
          ts,
        );
        this.deps.db.run(
          `INSERT OR IGNORE INTO tal_file_documents (version_id, active_generation, status, updated_at) VALUES (?, 0, ?, ?)`,
          curUpload.version_id,
          policy.extractMode === "none" ? "unsupported" : "not_processed",
          ts,
        );
        this.deps.db.run(
          `UPDATE tal_files SET current_version_id = ?, state = 'active', revision = ?, updated_at = ? WHERE id = ?`,
          curUpload.version_id,
          rev,
          ts,
          existing.id,
        );
        this.deps.quota.commitUpload(curUpload.reservation_bytes, headMeta.size, { isNewFile: false });
        this.deps.db.run(`UPDATE tal_file_upload_attempts SET state = 'committed', updated_at = ? WHERE id = ?`, ts, attempt.id);
        this.deps.db.run(
          `UPDATE tal_file_uploads
           SET state = 'completed', reservation_bytes = 0, committed_file_id = ?, committed_version_id = ?, updated_at = ?
           WHERE id = ?`,
          existing.id,
          curUpload.version_id,
          ts,
          curUpload.id,
        );
        this.deps.activity.record("file.replaced", `Uploaded new version (v${versionNum}) of file ${existing.id}`);
        return { replay: false as const, fileId: existing.id, versionId: curUpload.version_id };
      }

      // New file creation.
      let folderId = curUpload.folder_id;
      if (folderId && !this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, folderId)) {
        folderId = null;
      }
      const rev = allocateFileRevision(this.deps.db);
      this.deps.db.run(
        `INSERT INTO tal_files (
          id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at, trashed_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?, NULL)`,
        curUpload.target_file_id,
        folderId,
        curUpload.original_name,
        normalizeNameKey(curUpload.original_name),
        curUpload.description,
        curUpload.version_id,
        rev,
        ts,
        ts,
      );
      this.deps.db.run(
        `INSERT INTO tal_file_versions (
          id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
        curUpload.version_id,
        curUpload.target_file_id,
        attempt.object_key,
        headMeta.size,
        curUpload.declared_mime,
        detectedMime,
        etag,
        sha256,
        ts,
      );
      this.deps.db.run(
        `INSERT OR IGNORE INTO tal_file_documents (version_id, active_generation, status, updated_at) VALUES (?, 0, ?, ?)`,
        curUpload.version_id,
        policy.extractMode === "none" ? "unsupported" : "not_processed",
        ts,
      );
      this.deps.quota.commitUpload(curUpload.reservation_bytes, headMeta.size, { isNewFile: true });
      this.deps.db.run(`UPDATE tal_file_upload_attempts SET state = 'committed', updated_at = ? WHERE id = ?`, ts, attempt.id);
      this.deps.db.run(
        `UPDATE tal_file_uploads
         SET state = 'completed', reservation_bytes = 0, committed_file_id = ?, committed_version_id = ?, updated_at = ?
         WHERE id = ?`,
        curUpload.target_file_id,
        curUpload.version_id,
        ts,
        curUpload.id,
      );
      this.deps.activity.record("file.uploaded", `Uploaded file ${curUpload.target_file_id}`);
      return { replay: false as const, fileId: curUpload.target_file_id, versionId: curUpload.version_id };
    });

    if ("conflict" in committed) {
      this.deps.onCleanupScheduled?.();
      throw new AppError("CONFLICT", "The file was modified before replacement completed.", undefined, undefined, "FILES_REVISION_CONFLICT");
    }

    // Optional post-commit extraction request (failure must never roll back a valid original).
    let extractionJobId: string | null = null;
    if (!committed.replay && upload.request_extraction === 1 && this.deps.onRequestExtraction) {
      try {
        extractionJobId = this.deps.onRequestExtraction(
          committed.fileId,
          committed.versionId,
          upload.acknowledged_ai_processing === 1,
        );
      } catch {
        // Extraction failure never invalidates the committed file.
        extractionJobId = null;
      }
    }

    const finalUpload = this.getRow(uploadId)!;
    const file = this.deps.getFileDetail(committed.fileId);
    const verRow = this.deps.files.getVersionRow(committed.versionId)!;
    return {
      upload: presentUpload(finalUpload, this.getAttempt(finalUpload.current_attempt_id)),
      file,
      version: presentVersion(verRow, file.current_version_id),
      extraction_job_id: extractionJobId,
    };
  }

  /** Cancels an uncommitted upload, releasing reservation or queueing physical cleanup for any attempt keys. */
  cancel(uploadId: string): FileUploadSession {
    let scheduledCleanup = false;
    const result = this.deps.db.transaction(() => {
      const upload = this.getRow(uploadId);
      if (!upload) throw new NotFoundError("Upload session not found.");
      if (upload.state === "completed") {
        throw new AppError("CONFLICT", "Cannot cancel an already completed upload.", undefined, undefined, "FILES_REVISION_CONFLICT");
      }
      if (upload.state === "cancelled" || upload.state === "expired") {
        return presentUpload(upload, this.getAttempt(upload.current_attempt_id));
      }
      const ts = now();
      const attempts = this.deps.db.all<AttemptRow>(`SELECT * FROM tal_file_upload_attempts WHERE upload_id = ?`, upload.id);
      let cleanupBytes = 0;
      for (const att of attempts) {
        if (att.state !== "committed") {
          this.deps.db.run(`UPDATE tal_file_upload_attempts SET state = 'cancelled', updated_at = ? WHERE id = ?`, ts, att.id);
          this.deps.jobs.enqueueCleanup(att.object_key, "cancelled_upload", att.observed_bytes ?? upload.expected_size_bytes);
          cleanupBytes += att.observed_bytes ?? upload.expected_size_bytes;
          scheduledCleanup = true;
        }
      }
      this.deps.db.run(
        `UPDATE tal_file_uploads SET state = 'cancelled', reservation_bytes = 0, updated_at = ? WHERE id = ?`,
        ts,
        upload.id,
      );
      this.deps.quota.releaseReservation(upload.reservation_bytes, cleanupBytes);
      return presentUpload(this.getRow(upload.id)!, this.getAttempt(upload.current_attempt_id));
    });
    if (scheduledCleanup) this.deps.onCleanupScheduled?.();
    return result;
  }

  private expireUploadRow(upload: UploadRow): boolean {
    const ts = now();
    const attempts = this.deps.db.all<AttemptRow>(`SELECT * FROM tal_file_upload_attempts WHERE upload_id = ?`, upload.id);
    let cleanupBytes = 0;
    let hasCleanup = false;
    for (const att of attempts) {
      if (att.state !== "committed") {
        this.deps.db.run(`UPDATE tal_file_upload_attempts SET state = 'expired', updated_at = ? WHERE id = ?`, ts, att.id);
        this.deps.jobs.enqueueCleanup(att.object_key, "expired_upload", att.observed_bytes ?? upload.expected_size_bytes);
        cleanupBytes += att.observed_bytes ?? upload.expected_size_bytes;
        hasCleanup = true;
      }
    }
    this.deps.db.run(
      `UPDATE tal_file_uploads SET state = 'expired', reservation_bytes = 0, updated_at = ? WHERE id = ?`,
      ts,
      upload.id,
    );
    this.deps.quota.releaseReservation(upload.reservation_bytes, cleanupBytes);
    return hasCleanup;
  }

  private expireStaleInternal(atIso = now()): number {
    const expired = this.deps.db.all<UploadRow>(
      `SELECT * FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored') AND expires_at <= ? LIMIT 50`,
      atIso,
    );
    for (const u of expired) this.expireUploadRow(u);
    return expired.length;
  }

  /** Expires abandoned upload reservations and enqueues cleanup tombstones for any attempts. */
  expireStale(atIso = now()): number {
    const count = this.deps.db.transaction(() => this.expireStaleInternal(atIso));
    if (count > 0) this.deps.onCleanupScheduled?.();
    return count;
  }
}
