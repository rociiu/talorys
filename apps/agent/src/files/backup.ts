import { createHash } from "node:crypto";
import {
  BACKUP_MAX_BYTES,
  FILE_BACKUP_EXPORT_MAX_LIFETIME_MS,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_VERSION,
  FILE_LIMITS,
  TALORYS_VERSION,
  type FileBackupExportSessionInfo,
  type FileBackupImportPendingPage,
  type FileBackupImportSessionInfo,
  type FileBackupManifest,
  fileBackupManifestSchema,
  utf8ByteLength,
} from "@talorys/shared";
import { type Database, newId } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { allocateFileRevision, normalizeNameKey } from "../db/repositories/folders";
import type { FileRepository } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage, StoredObjectMeta } from "./storage";
import { classifyFileFormat, createVerifiedUploadStream, normalizeMime, originalObjectKey, sniffMime, type StreamInspectResult } from "./security";
import {
  cancelExportSession,
  cancelImportSession,
  commitImportSession,
  estimateSingleManifestMinBytes,
  expireStaleBackupSessionsInternal,
  exportPart,
  getImportSession,
  listImportPending,
  startExportSession,
  startImportSession,
  uploadImportPart,
  type ExportPartResult,
  type MultipartBackupContext,
  type UploadImportPartResult,
} from "./backup-multipart";

export interface FileBackupImportSummary {
  folders_imported: number;
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary: number;
  awaiting_version_ids: string[];
  awaiting_truncated?: boolean;
  unverified_version_ids: string[];
  unverified_count?: number;
  known_missing_version_ids?: string[];
  known_missing_source_count?: number;
  links_imported: number;
  skipped_links: { link_id: string; reason: string }[];
  skipped_links_count?: number;
  conflicts: { version_id: string; reason: string }[];
  conflicts_count?: number;
}

export interface RestoreAttemptRow {
  id: string;
  version_id: string;
  file_id: string;
  object_key: string;
  claim_generation: number;
  state: "reserved" | "receiving" | "stored" | "committed" | "failed" | "cancelled" | "expired";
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

export interface FileBackupDeps {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
  isEnabled: () => boolean;
  onCleanupScheduled?: () => void;
  onScheduleChanged?: () => void;
  createUploadStream?: typeof createVerifiedUploadStream;
  nowMs?: () => number;
}

/**
 * Complete & metadata-only Files backup/restore with snapshot export pins,
 * durable attempt tracking, quota & transfer-cap enforcement, SHA-256 verification,
 * fresh installation-scoped R2 keys, and crash recovery.
 * Never exports or imports raw R2 object keys, credentials, or rebuildable search indexes.
 */
export class FileBackupService {
  constructor(private readonly deps: FileBackupDeps) {}

  private nowIso(): string {
    return new Date((this.deps.nowMs ?? Date.now)()).toISOString();
  }

  private requireWritableStorage(): FileStorage {
    const storage = this.deps.getStorage();
    if (!storage) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (!this.deps.isEnabled()) {
      throw new AppError("FORBIDDEN", "Restoring new binary content is disabled while Files is turned off in Settings.", undefined, undefined, "FILES_DISABLED");
    }
    return storage;
  }

  private multipartCtx(): MultipartBackupContext {
    return {
      db: this.deps.db,
      files: this.deps.files,
      jobs: this.deps.jobs,
      quota: this.deps.quota,
      activity: this.deps.activity,
      nowIso: () => this.nowIso(),
      requireWritableStorage: () => {
        this.requireWritableStorage();
      },
      expireStaleRestoreAttemptsInternal: (atIso) => this.expireStaleRestoreAttemptsInternal(atIso),
      resolveRestoreTarget: (fileId) => this.resolveRestoreTarget(fileId),
      onCleanupScheduled: this.deps.onCleanupScheduled,
      onScheduleChanged: this.deps.onScheduleChanged,
    };
  }

  // ---------- Multipart v2 Export & Resumable Staged Import ----------

  startExportSession(opts: { pin?: boolean; metadataOnly?: boolean; partMaxBytes?: number } = {}): FileBackupExportSessionInfo {
    return startExportSession(this.multipartCtx(), opts);
  }

  exportPart(snapshotId: string, cursor?: string | null): ExportPartResult {
    return exportPart(this.multipartCtx(), snapshotId, cursor);
  }

  cancelExportSession(snapshotId: string): boolean {
    return cancelExportSession(this.multipartCtx(), snapshotId);
  }

  renewExportPin(pinId: string): { pin_id: string; expires_at: string } {
    const nextIso = this.deps.db.transaction(() =>
      this.deps.jobs.renewExportPin(pinId, FILE_LIMITS.exportPinTtlMs, FILE_BACKUP_EXPORT_MAX_LIFETIME_MS),
    );
    if (!nextIso) {
      throw new AppError(
        "CONFLICT",
        "Export snapshot pin expired or reached its maximum renewal lifetime.",
        undefined,
        undefined,
        "FILES_EXPORT_PINNED",
      );
    }
    this.deps.onScheduleChanged?.();
    return { pin_id: pinId, expires_at: nextIso };
  }

  startImportSession(rawIndex: unknown): FileBackupImportSessionInfo {
    return startImportSession(this.multipartCtx(), rawIndex);
  }

  getImportSession(sessionId: string): FileBackupImportSessionInfo & { summary?: FileBackupImportSummary } {
    return getImportSession(this.multipartCtx(), sessionId);
  }

  uploadImportPart(sessionId: string, partIndex: number, rawBytes: Uint8Array): UploadImportPartResult {
    return uploadImportPart(this.multipartCtx(), sessionId, partIndex, rawBytes);
  }

  commitImportSession(sessionId: string): { imported: FileBackupImportSummary; session_id: string } {
    return commitImportSession(this.multipartCtx(), sessionId);
  }

  listImportPending(sessionId: string, opts: { cursor?: string; limit?: number } = {}): FileBackupImportPendingPage {
    return listImportPending(this.multipartCtx(), sessionId, opts);
  }

  cancelImportSession(sessionId: string): boolean {
    return cancelImportSession(this.multipartCtx(), sessionId);
  }

  expireStaleBackupSessions(atIso = this.nowIso()): number {
    const count = this.deps.db.transaction(() => expireStaleBackupSessionsInternal(this.multipartCtx(), atIso));
    if (count > 0) this.deps.onCleanupScheduled?.();
    return count;
  }

  /**
   * Builds a legacy v1 single-file Files manifest.
   * Refuses to produce a single-file manifest exceeding `BACKUP_MAX_BYTES` so no valid generated
   * backup can ever exceed the restore endpoint's body limit (directing callers to multipart export).
   * When `createPin` is false (e.g. GET /api/files/backup/manifest), performs ZERO SQLite writes.
   */
  exportManifest(opts: { createPin?: boolean; metadataOnly?: boolean } = {}): FileBackupManifest {
    const build = (): FileBackupManifest => {
      // Fast O(1) SQL lower-bound size guard BEFORE buffering full library rows in Worker memory.
      const estimatedMinBytes = estimateSingleManifestMinBytes(this.deps.db);
      if (estimatedMinBytes > BACKUP_MAX_BYTES) {
        throw new AppError(
          "PAYLOAD_TOO_LARGE",
          "Files library manifest exceeds the single-file backup limit. Use multipart backup export instead.",
          { max_bytes: BACKUP_MAX_BYTES, estimated_bytes: estimatedMinBytes },
          undefined,
          "FILES_BACKUP_TOO_LARGE",
        );
      }

      const snapshotId = newId();
      const exportedAt = this.nowIso();

      const folders = this.deps.db.all<{ id: string; parent_id: string | null; name: string; created_at: string; updated_at: string }>(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT id, 0 FROM tal_folders WHERE parent_id IS NULL
           UNION ALL
           SELECT f.id, t.depth + 1 FROM tal_folders f JOIN tree t ON f.parent_id = t.id WHERE t.depth < ?
         )
         SELECT f.id, f.parent_id, f.name, f.created_at, f.updated_at
         FROM tal_folders f LEFT JOIN tree t ON t.id = f.id
         ORDER BY coalesce(t.depth, 999) ASC, f.created_at ASC`,
        FILE_LIMITS.maxFolderDepth + 2,
      );

      const files = this.deps.db.all<{
        id: string;
        folder_id: string | null;
        name: string;
        description: string;
        favorite: number;
        current_version_id: string | null;
        state: "active" | "trashed" | "missing";
        created_at: string;
        updated_at: string;
        trashed_at: string | null;
      }>(
        `SELECT id, folder_id, name, description, favorite, current_version_id, state, created_at, updated_at, trashed_at
         FROM tal_files WHERE state IN ('active','trashed','missing') ORDER BY created_at ASC`,
      );

      const versions = this.deps.db.all<{
        id: string;
        file_id: string;
        version_number: number;
        size_bytes: number;
        declared_mime: string;
        detected_mime: string;
        sha256: string | null;
        state: "ready" | "missing";
        created_at: string;
      }>(
        `SELECT v.id, v.file_id, v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.sha256, v.state, v.created_at
         FROM tal_file_versions v
         JOIN tal_files f ON f.id = v.file_id
         WHERE f.state IN ('active','trashed','missing') AND v.state IN ('ready','missing')
         ORDER BY v.created_at ASC, v.version_number ASC`,
      );

      const links = this.deps.db.all<{
        id: string;
        entity_type: "task" | "project" | "note" | "message";
        entity_id: string;
        file_id: string;
        version_id: string | null;
        created_at: string;
      }>(
        `SELECT id, 'task' AS entity_type, task_id AS entity_id, file_id, version_id, created_at FROM tal_task_files
         UNION ALL
         SELECT id, 'project' AS entity_type, project_id AS entity_id, file_id, version_id, created_at FROM tal_project_files
         UNION ALL
         SELECT id, 'note' AS entity_type, note_id AS entity_id, file_id, version_id, created_at FROM tal_note_files
         UNION ALL
         SELECT id, 'message' AS entity_type, message_id AS entity_id, file_id, version_id, created_at
         FROM tal_message_files WHERE unavailable = 0 AND file_id IS NOT NULL`,
      );

      const readyVersions = versions.filter((v) => v.state === "ready");
      const readyIds = readyVersions.map((v) => v.id);
      const missingIds = versions.filter((v) => v.state !== "ready").map((v) => v.id);
      const unverifiedIds = readyVersions.filter((v) => !v.sha256 || !/^[0-9a-f]{64}$/i.test(v.sha256)).map((v) => v.id);

      // Newly generated complete backups require valid SHA-256 checksums for every ready binary.
      if (!opts.metadataOnly && opts.createPin && unverifiedIds.length > 0) {
        throw new AppError(
          "CONFLICT",
          `Cannot create a verified complete backup because ${unverifiedIds.length} version(s) lack SHA-256 checksums.`,
          { unverified_versions: unverifiedIds },
        );
      }

      const candidateManifest: FileBackupManifest = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_VERSION,
        snapshot_id: snapshotId,
        ...(opts.createPin && !opts.metadataOnly && readyIds.length > 0 ? { pin_id: snapshotId } : {}),
        exported_at: exportedAt,
        app_version: TALORYS_VERSION,
        metadata_only: opts.metadataOnly ?? false,
        folders,
        files: files.map((f) => ({ ...f, favorite: f.favorite === 1 })),
        versions,
        links,
        missing_versions: missingIds,
        unverified_versions: unverifiedIds,
      };

      const serializedBytes = utf8ByteLength(JSON.stringify(candidateManifest));
      if (serializedBytes > BACKUP_MAX_BYTES) {
        throw new AppError(
          "PAYLOAD_TOO_LARGE",
          "Files library manifest exceeds the single-file backup limit. Use multipart backup export instead.",
          { max_bytes: BACKUP_MAX_BYTES, actual_bytes: serializedBytes },
          undefined,
          "FILES_BACKUP_TOO_LARGE",
        );
      }

      if (opts.createPin && !opts.metadataOnly) {
        this.deps.jobs.expireExportPins();
        if (readyIds.length > 0) {
          this.deps.jobs.createExportPins(snapshotId, readyIds, FILE_LIMITS.exportPinTtlMs);
        }
        this.deps.activity.record("file.backup_exported", `Exported files manifest (${files.length} files, ${versions.length} versions)`);
      }

      return candidateManifest;
    };

    if (!opts.createPin) return build();
    const manifest = this.deps.db.transaction(build);
    if (manifest.pin_id) this.deps.onScheduleChanged?.();
    return manifest;
  }

  cancelExportPin(pinId: string): number {
    const released = this.deps.jobs.releaseExportPin(pinId);
    if (released) this.deps.onCleanupScheduled?.();
    return released;
  }

  /** Streams one original version for complete backup download, checking optional export pin. */
  async exportObject(versionId: string, pinId?: string): Promise<{
    body: ReadableStream<Uint8Array>;
    size: number;
    mimeType: string;
    sha256: string | null;
    filename: string;
  }> {
    const storage = this.deps.getStorage();
    if (!storage) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (pinId && !this.deps.jobs.hasActiveExportPin(pinId, versionId)) {
      throw new AppError("CONFLICT", "Export snapshot pin expired or does not cover this version.", undefined, undefined, "FILES_EXPORT_PINNED");
    }
    const ver = this.deps.files.getVersionRow(versionId);
    if (ver?.state !== "ready") {
      throw new AppError("NOT_FOUND", "File version is unavailable for export.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    const file = this.deps.files.getRow(ver.file_id);
    if (!file || file.state === "purging") {
      throw new AppError("NOT_FOUND", "File version is unavailable for export.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    this.deps.quota.recordOp("class_b", 1);
    let obj: Awaited<ReturnType<FileStorage["get"]>>;
    try {
      obj = await storage.get(ver.object_key);
    } catch (error) {
      if (error instanceof AppError) throw error;
      this.deps.quota.recordStorageDegraded();
      throw new AppError("SERVICE_UNAVAILABLE", "Storage is temporarily unreachable.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
    }
    if (!obj) {
      this.deps.quota.markVersionMissing(ver.file_id, ver.id);
      throw new AppError("NOT_FOUND", "Original binary object is missing in storage.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    this.deps.quota.recordStorageOk();
    return {
      body: obj.body,
      size: obj.size,
      mimeType: ver.detected_mime,
      sha256: ver.sha256,
      filename: file.name,
    };
  }

  /**
   * Stage 1 of restore: strictly validates manifest integrity (duplicates, pointer consistency,
   * cross-file references, folder cycles/depth including local ancestry, file/version/quota limits),
   * stages missing versions, reuses identical verified versions, and reports conflicts explicitly.
   */
  importManifest(raw: unknown, opts: { inTransaction?: boolean } = {}): FileBackupImportSummary {
    const parsed = fileBackupManifestSchema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZod(parsed.error);
    const manifest = parsed.data;

    // Restoring binary backups requires R2 configured and Files enabled; metadata-only workspace imports stay allowed.
    if (!manifest.metadata_only && !opts.inTransaction) {
      this.requireWritableStorage();
    }

    // 1. Structural manifest integrity validation (reject malformed/hostile duplicates & cross-file pointers).
    const folderIds = new Set<string>();
    const folderMap = new Map<string, FileBackupManifest["folders"][number]>();
    for (const folder of manifest.folders) {
      if (folderIds.has(folder.id)) {
        throw new ValidationError(`Backup manifest contains duplicate folder ID (${folder.id}).`);
      }
      folderIds.add(folder.id);
      folderMap.set(folder.id, folder);
    }

    const fileIds = new Set<string>();
    const fileMap = new Map<string, FileBackupManifest["files"][number]>();
    for (const file of manifest.files) {
      if (fileIds.has(file.id)) {
        throw new ValidationError(`Backup manifest contains duplicate file ID (${file.id}).`);
      }
      fileIds.add(file.id);
      fileMap.set(file.id, file);
    }

    const versionIds = new Set<string>();
    const versionMap = new Map<string, FileBackupManifest["versions"][number]>();
    const fileVersionNumbers = new Set<string>();
    for (const v of manifest.versions) {
      if (versionIds.has(v.id)) {
        throw new ValidationError(`Backup manifest contains duplicate version ID (${v.id}).`);
      }
      const numKey = `${v.file_id}:${v.version_number}`;
      if (fileVersionNumbers.has(numKey)) {
        throw new ValidationError(`Backup manifest contains duplicate version number (${v.version_number}) for file ${v.file_id}.`);
      }
      versionIds.add(v.id);
      fileVersionNumbers.add(numKey);
      versionMap.set(v.id, v);
    }

    const linkIds = new Set<string>();
    for (const link of manifest.links) {
      if (linkIds.has(link.id)) {
        throw new ValidationError(`Backup manifest contains duplicate link ID (${link.id}).`);
      }
      linkIds.add(link.id);
    }

    // Validate current_version_id pointers refer to a version belonging to the SAME file (in manifest or local DB).
    for (const f of manifest.files) {
      if (!f.current_version_id) continue;
      const manifestVer = versionMap.get(f.current_version_id);
      if (manifestVer) {
        if (manifestVer.file_id !== f.id) {
          throw new ValidationError(`File ${f.id} points to current_version_id ${f.current_version_id} belonging to another file.`, undefined, "FILES_VERSION_MISMATCH");
        }
      } else {
        const localVer = this.deps.files.getVersionRow(f.current_version_id);
        // Only the workspace importer splits files and versions across independent parts.
        if (!localVer && opts.inTransaction && manifest.metadata_only) continue;
        if (!localVer || localVer.file_id !== f.id) {
          throw new ValidationError(`File ${f.id} references invalid current_version_id ${f.current_version_id}.`, undefined, "FILES_VERSION_MISMATCH");
        }
      }
    }

    // Validate folder parent graph has no cycles and respects max depth (combining manifest + existing local folders).
    const localParentOf = (id: string): string | null =>
      this.deps.db.one<{ parent_id: string | null }>(`SELECT parent_id FROM tal_folders WHERE id = ?`, id)?.parent_id ?? null;

    for (const folder of manifest.folders) {
      let depth = 0;
      let cur: string | null = folder.parent_id;
      const seen = new Set<string>([folder.id]);
      while (cur) {
        if (seen.has(cur)) throw new ValidationError("Backup contains a folder cycle.", undefined, "FILES_FOLDER_CYCLE");
        seen.add(cur);
        depth++;
        if (depth > FILE_LIMITS.maxFolderDepth) {
          throw new ValidationError("Backup exceeds maximum folder depth.", undefined, "FILES_FOLDER_DEPTH");
        }
        const mParent = folderMap.get(cur);
        cur = mParent ? mParent.parent_id : localParentOf(cur);
      }
    }

    const run = (): FileBackupImportSummary => {
      this.expireStaleRestoreAttemptsInternal();

      // Validate file/version count caps and storage quota headroom BEFORE writing.
      const ledger = this.deps.quota.ledger();
      const newFileCount = manifest.files.filter((f) => !this.deps.files.getRow(f.id)).length;
      if (ledger.file_count + ledger.reserved_files + newFileCount > FILE_LIMITS.maxFiles) {
        throw new AppError("CONFLICT", `Importing this backup would exceed the maximum file limit (${FILE_LIMITS.maxFiles}).`, { max: FILE_LIMITS.maxFiles }, undefined, "FILES_COUNT_LIMIT");
      }
      const newVersions = manifest.versions.filter((v) => !this.deps.files.getVersionRow(v.id));
      if (ledger.version_count + ledger.reserved_versions + newVersions.length > FILE_LIMITS.maxVersions) {
        throw new AppError("CONFLICT", `Importing this backup would exceed the maximum version limit (${FILE_LIMITS.maxVersions}).`, { max: FILE_LIMITS.maxVersions }, undefined, "FILES_COUNT_LIMIT");
      }

      const cfg = this.deps.quota.fileSettings();
      const totalNeeded = newVersions.reduce((sum, v) => sum + v.size_bytes, 0);
      if (this.deps.quota.totalManagedBytes(ledger) + totalNeeded > cfg.maxStorageBytes) {
        throw new AppError("CONFLICT", "Storage quota is insufficient for this backup.", undefined, undefined, "FILES_QUOTA_EXCEEDED");
      }

      let foldersImported = 0;
      let filesImported = 0;
      let versionsReused = 0;
      const awaiting = new Set<string>();
      const unverified = new Set<string>();
      const knownMissingSource = new Set<string>();
      let linksImported = 0;
      const skippedLinks: { link_id: string; reason: string }[] = [];
      const conflicts: { version_id: string; reason: string }[] = [];
      const conflictedVersionIds = new Set<string>();
      const ts = this.nowIso();

      // 1. Folders (parents first).
      const orderedFolders = [...manifest.folders].sort((a, b) => {
        const depthOf = (id: string | null) => {
          let d = 0;
          let c = id;
          while (c && d <= FILE_LIMITS.maxFolderDepth) {
            d++;
            c = folderMap.get(c)?.parent_id ?? localParentOf(c);
          }
          return d;
        };
        return depthOf(a.parent_id) - depthOf(b.parent_id);
      });
      for (const f of orderedFolders) {
        if (this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.id)) continue;
        const parentId = f.parent_id && this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.parent_id) ? f.parent_id : null;
        const nameKey = normalizeNameKey(f.name);
        const dup = this.deps.db.one(
          `SELECT 1 FROM tal_folders WHERE coalesce(parent_id, '') = coalesce(?, '') AND name_key = ?`,
          parentId,
          nameKey,
        );
        if (dup) continue;
        const rev = allocateFileRevision(this.deps.db);
        this.deps.db.run(
          `INSERT INTO tal_folders (id, parent_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          f.id,
          parentId,
          f.name,
          nameKey,
          rev,
          f.created_at,
          f.updated_at,
        );
        foldersImported++;
      }

      const stageTarget = (file: FileBackupManifest["files"][number], revision: number) => {
        if (!file.current_version_id) {
          this.deps.db.run("DELETE FROM tal_file_restore_targets WHERE file_id = ?", file.id);
          return;
        }
        this.deps.db.run(
          `INSERT OR REPLACE INTO tal_file_restore_targets (file_id, version_id, file_revision) VALUES (?, ?, ?)`,
          file.id, file.current_version_id, revision,
        );
      };

      // 2. Files (metadata starts in `missing` if no verified binary exists locally yet; never overwrites purging or newer local edits).
      for (const f of manifest.files) {
        const existing = this.deps.files.getRow(f.id);
        if (existing) {
          if (existing.state === "purging") continue;
          if (existing.updated_at >= f.updated_at) continue;
          const folderId = f.folder_id && this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.folder_id) ? f.folder_id : null;
          const rev = allocateFileRevision(this.deps.db);
          this.deps.db.run(
            `UPDATE tal_files SET folder_id = ?, name = ?, name_key = ?, description = ?, favorite = ?, revision = ?, updated_at = ? WHERE id = ?`,
            folderId,
            f.name,
            normalizeNameKey(f.name),
            f.description,
            f.favorite ? 1 : 0,
            rev,
            f.updated_at,
            f.id,
          );
          stageTarget(f, rev);
          filesImported++;
          continue;
        }
        const folderId = f.folder_id && this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.folder_id) ? f.folder_id : null;
        const rev = allocateFileRevision(this.deps.db);
        const initialState = f.state === "trashed" ? "trashed" : "missing";
        this.deps.db.run(
          `INSERT INTO tal_files (
            id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at, trashed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          f.id,
          folderId,
          f.name,
          normalizeNameKey(f.name),
          f.description,
          f.favorite ? 1 : 0,
          null,
          initialState,
          rev,
          f.created_at,
          f.updated_at,
          f.trashed_at,
        );
        stageTarget(f, rev);
        filesImported++;
      }

      // 3. Immutable versions (reuse identical verified versions; report immutable & version-number collisions explicitly).
      for (const v of manifest.versions) {
        const parent = this.deps.files.getRow(v.file_id);
        if (!parent || parent.state === "purging") {
          conflicts.push({ version_id: v.id, reason: parent?.state === "purging" ? "file_purging" : "file_unavailable" });
          conflictedVersionIds.add(v.id);
          continue;
        }
        const existing = this.deps.files.getVersionRow(v.id);
        if (existing) {
          const shaConflict =
            (existing.sha256 && v.sha256 && existing.sha256.toLowerCase() !== v.sha256.toLowerCase())
            || (existing.sha256 && !v.sha256 && existing.state === "ready");
          if (existing.state === "purging") {
            conflicts.push({ version_id: v.id, reason: "version_purging" });
            conflictedVersionIds.add(v.id);
          } else if (existing.file_id !== v.file_id || existing.size_bytes !== v.size_bytes || shaConflict) {
            conflicts.push({ version_id: v.id, reason: "immutable_version_collision" });
            conflictedVersionIds.add(v.id);
          } else if (existing.state === "ready") {
            versionsReused++;
          } else {
            awaiting.add(v.id);
            if (!v.sha256 && !existing.sha256) unverified.add(v.id);
            if (v.state !== "ready") knownMissingSource.add(v.id);
          }
          continue;
        }

        // Check for conflicting (file_id, version_number) belonging to a different version ID.
        const numCollision = this.deps.db.one<{ id: string }>(
          `SELECT id FROM tal_file_versions WHERE file_id = ? AND version_number = ?`,
          v.file_id,
          v.version_number,
        );
        if (numCollision) {
          conflicts.push({ version_id: v.id, reason: "version_number_collision" });
          conflictedVersionIds.add(v.id);
          continue;
        }

        // No R2 object exists until importObject commits a verified upload.
        const freshKey = `missing/${v.id}`;
        this.deps.db.run(
          `INSERT INTO tal_file_versions (
            id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'missing', ?)`,
          v.id,
          v.file_id,
          v.version_number,
          freshKey,
          v.size_bytes,
          normalizeMime(v.declared_mime),
          normalizeMime(v.detected_mime),
          v.sha256 ? v.sha256.toLowerCase() : null,
          v.created_at,
        );
        const policy = classifyFileFormat(v.detected_mime, v.declared_mime);
        // Never automatically trigger AI processing on imported content.
        this.deps.db.run(
          `INSERT OR IGNORE INTO tal_file_documents (version_id, active_generation, last_generation, status, updated_at) VALUES (?, 0, 0, ?, ?)`,
          v.id,
          policy.extractMode === "none" ? "unsupported" : "not_processed",
          ts,
        );
        awaiting.add(v.id);
        if (!v.sha256) unverified.add(v.id);
        if (v.state !== "ready") knownMissingSource.add(v.id);
      }

      // Resolve only same-file versions. Never promote a conflicting version or
      // hide a working original while its replacement still needs a binary.
      for (const id of conflictedVersionIds) {
        this.deps.db.run("DELETE FROM tal_file_restore_targets WHERE version_id = ? AND file_id = ?", id, versionMap.get(id)!.file_id);
      }
      const candidates = new Set([...fileIds, ...manifest.versions.map((v) => v.file_id)]);
      for (const fileId of candidates) this.resolveRestoreTarget(fileId);

      // 4. Typed relationships (strict cross-file validation & conflict reporting; never silently link unrelated objects).
      for (const link of manifest.links) {
        const targetFile = this.deps.files.getRow(link.file_id);
        if (!targetFile || targetFile.state === "purging") {
          skippedLinks.push({ link_id: link.id, reason: "file_unavailable" });
          continue;
        }
        if (link.version_id) {
          if (conflictedVersionIds.has(link.version_id)) {
            skippedLinks.push({ link_id: link.id, reason: "version_conflict" });
            continue;
          }
          const ver = this.deps.files.getVersionForFile(link.file_id, link.version_id);
          if (!ver || ver.state === "purging") {
            skippedLinks.push({ link_id: link.id, reason: "version_mismatch_or_unavailable" });
            continue;
          }
        }

        if (link.entity_type === "task") {
          if (!this.deps.db.one(`SELECT 1 FROM tal_tasks WHERE id = ?`, link.entity_id)) {
            skippedLinks.push({ link_id: link.id, reason: "target_missing" });
            continue;
          }
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_task_files (id, task_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "project") {
          if (!this.deps.db.one(`SELECT 1 FROM tal_projects WHERE id = ?`, link.entity_id)) {
            skippedLinks.push({ link_id: link.id, reason: "target_missing" });
            continue;
          }
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_project_files (id, project_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "note") {
          if (!this.deps.db.one(`SELECT 1 FROM tal_notes WHERE id = ?`, link.entity_id)) {
            skippedLinks.push({ link_id: link.id, reason: "target_missing" });
            continue;
          }
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_note_files (id, note_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "message") {
          if (!link.version_id) {
            skippedLinks.push({ link_id: link.id, reason: "message_link_missing_version" });
            continue;
          }
          const msg = this.deps.db.one<{ conversation_id: string }>(`SELECT conversation_id FROM tal_messages WHERE id = ?`, link.entity_id);
          if (!msg) {
            skippedLinks.push({ link_id: link.id, reason: "target_missing" });
            continue;
          }
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_message_files (id, message_id, file_id, version_id, unavailable, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
          // Any restored conversation with message file attachments stays durably document-protected.
          this.deps.db.run(
            `UPDATE tal_conversations
             SET doc_protected = 1,
                 doc_protected_at = coalesce(doc_protected_at, ?),
                 doc_protected_reason = coalesce(doc_protected_reason, 'backup_restore')
             WHERE id = ? AND doc_protected = 0`,
            ts,
            msg.conversation_id,
          );
        }
      }

      this.deps.quota.recomputeLedger(true);
      this.deps.activity.record(
        "file.backup_imported",
        `Staged files backup manifest (${filesImported} files, ${awaiting.size} awaiting binary)`,
      );

      return {
        folders_imported: foldersImported,
        files_imported: filesImported,
        versions_reused: versionsReused,
        versions_awaiting_binary: awaiting.size,
        awaiting_version_ids: [...awaiting],
        unverified_version_ids: [...unverified],
        unverified_count: unverified.size,
        known_missing_version_ids: [...knownMissingSource],
        known_missing_source_count: knownMissingSource.size,
        links_imported: linksImported,
        skipped_links: skippedLinks,
        skipped_links_count: skippedLinks.length,
        conflicts,
        conflicts_count: conflicts.length,
      };
    };
    return opts.inTransaction ? run() : this.deps.db.transaction(run);
  }

  /** Called inside the manifest or binary commit transaction. Local edits supersede a staged restore. */
  private resolveRestoreTarget(fileId: string): void {
    const { db } = this.deps;
    const target = db.one<{ version_id: string; file_revision: number }>(
      "SELECT version_id, file_revision FROM tal_file_restore_targets WHERE file_id = ?", fileId,
    );
    if (!target) return;
    const file = this.deps.files.requireRow(fileId);
    if (file.revision === target.file_revision && file.state !== "purging") {
      const version = this.deps.files.getVersionForFile(fileId, target.version_id);
      if (!version || (version.state === "missing" && file.current_version_id && file.state === "active")) return;
      if (version.state !== "purging") {
        const state = file.state === "trashed" ? "trashed" : version.state === "ready" ? "active" : "missing";
        db.run(
          "UPDATE tal_files SET current_version_id = ?, state = ?, revision = ? WHERE id = ?",
          version.id, state, allocateFileRevision(db), fileId,
        );
      }
    }
    db.run("DELETE FROM tal_file_restore_targets WHERE file_id = ?", fileId);
  }

  /**
   * Stage 2 of restore: durable attempt lifecycle:
   *   Reserve capacity -> Claim restore attempt -> Stream verified bytes -> Verify checksum
   *   -> Commit immutable version -> Release reservation -> Recover/clean up failed attempts.
   * Never holds a SQLite transaction across R2 I/O.
   */
  async importObject(
    versionId: string,
    body: ReadableStream<Uint8Array> | null,
    opts: { contentLengthHeader?: string | null; isSessionValid?: () => Promise<boolean> | boolean } = {},
  ): Promise<{
    version_id: string;
    reused: boolean;
    verified: boolean;
    sha256: string;
    size_bytes: number;
  }> {
    const storage = this.requireWritableStorage();

    // Early Content-Length check (authoritative check still runs on actual stream bytes).
    if (opts.contentLengthHeader !== undefined && opts.contentLengthHeader !== null && opts.contentLengthHeader !== "") {
      const trimmedLen = opts.contentLengthHeader.trim();
      if (!/^\d+$/.test(trimmedLen)) {
        throw new ValidationError("Invalid Content-Length header.", undefined, "FILES_UPLOAD_SIZE_MISMATCH");
      }
      const parsedLen = Number(trimmedLen);
      if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
        throw new ValidationError("Invalid Content-Length header.", undefined, "FILES_UPLOAD_SIZE_MISMATCH");
      }
      const preVer = this.deps.files.getVersionRow(versionId);
      if (preVer && parsedLen > preVer.size_bytes) {
        throw new AppError(
          "PAYLOAD_TOO_LARGE",
          `Content-Length (${parsedLen}) exceeds manifest version size (${preVer.size_bytes}).`,
          { expected_bytes: preVer.size_bytes, observed_bytes: parsedLen },
          undefined,
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }
      if (preVer && parsedLen < preVer.size_bytes) {
        throw new ValidationError(
          `Content-Length (${parsedLen}) does not match manifest version size (${preVer.size_bytes}).`,
          { expected_bytes: preVer.size_bytes, observed_bytes: parsedLen },
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }
    }

    let expiredCleanup = false;

    // Step 1: Atomically validate, fence concurrent restores, reserve quota/transfer/op budgets, and persist attempt BEFORE R2 I/O.
    const claimed = this.deps.db.transaction(() => {
      expiredCleanup = this.expireStaleRestoreAttemptsInternal() > 0;

      const ver = this.deps.files.getVersionRow(versionId);
      if (!ver) throw new NotFoundError("Staged version not found. Import the manifest first.");
      const file = this.deps.files.requireRow(ver.file_id);

      if (file.state === "purging" || ver.state === "purging") {
        throw new AppError("CONFLICT", "Cannot restore a file being purged.", undefined, undefined, "FILES_SOURCE_UNAVAILABLE");
      }

      // Ready versions are immutable and can never be overwritten.
      if (ver.state === "ready") {
        return {
          alreadyReady: true as const,
          ver,
          file,
        };
      }

      const ts = this.nowIso();
      // Fence concurrent restore attempts targeting the same version.
      const active = this.deps.db.one<RestoreAttemptRow>(
        `SELECT * FROM tal_file_restore_attempts
         WHERE version_id = ? AND state IN ('reserved','receiving','stored') AND lease_expires_at > ?
         LIMIT 1`,
        versionId,
        ts,
      );
      if (active) {
        throw new AppError("CONFLICT", "A restore transfer is already in progress for this version.", undefined, undefined, "FILES_UPLOAD_IN_PROGRESS");
      }

      // Validate request-body preconditions BEFORE claiming a restore attempt or reserving quota.
      if (!body || typeof body.getReader !== "function") {
        throw new ValidationError("Restore body is required.", undefined, "FILES_UPLOAD_INVALID_STREAM");
      }
      if (body.locked) {
        throw new ValidationError("Restore body stream is already locked.", undefined, "FILES_UPLOAD_INVALID_STREAM");
      }

      // Enforce total storage quota, active transfer cap, daily upload volume, and daily Class A op budget atomically.
      this.deps.quota.reserveRestore(ver.size_bytes);
      this.deps.quota.recordOp("class_a", 1);

      const nextGen =
        (this.deps.db.one<{ g: number | null }>(`SELECT max(claim_generation) AS g FROM tal_file_restore_attempts WHERE version_id = ?`, ver.id)?.g ?? 0) + 1;
      const attemptId = newId();
      const freshKey = originalObjectKey(storage.installationId, ver.file_id, ver.id, attemptId);
      const leaseExpiresAt = new Date(Date.parse(ts) + FILE_LIMITS.attemptLeaseMs).toISOString();

      this.deps.db.run(
        `INSERT INTO tal_file_restore_attempts (
          id, version_id, file_id, object_key, claim_generation, state, reserved_bytes, lease_expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'receiving', ?, ?, ?, ?)`,
        attemptId,
        ver.id,
        ver.file_id,
        freshKey,
        nextGen,
        ver.size_bytes,
        leaseExpiresAt,
        ts,
        ts,
      );

      return {
        alreadyReady: false as const,
        ver,
        file,
        attempt: this.deps.db.one<RestoreAttemptRow>(`SELECT * FROM tal_file_restore_attempts WHERE id = ?`, attemptId)!,
      };
    });

    if (expiredCleanup) this.deps.onCleanupScheduled?.();
    if (claimed.alreadyReady) {
      return {
        version_id: claimed.ver.id,
        reused: true,
        verified: Boolean(claimed.ver.sha256),
        sha256: claimed.ver.sha256 ?? "",
        size_bytes: claimed.ver.size_bytes,
      };
    }

    const { ver, file, attempt } = claimed;
    this.deps.onScheduleChanged?.();

    let verified: StreamInspectResult | null = null;
    let putStarted = false;
    let putPromise: Promise<StoredObjectMeta> | null = null;

    try {
      verified = (this.deps.createUploadStream ?? createVerifiedUploadStream)(
        body,
        ver.size_bytes,
        FILE_LIMITS.maxOriginalBytes,
      );

      putStarted = true;
      const activeVerified = verified;
      putPromise = storage
        .put(attempt.object_key, activeVerified.readable, {
          contentType: ver.declared_mime,
          onlyIfAbsent: true,
        })
        .catch(async (err) => {
          await activeVerified.abort(err);
          throw err;
        });

      const [storedMeta, inspect] = await Promise.all([putPromise, activeVerified.done]);

      if (storedMeta.size !== ver.size_bytes) {
        throw new ValidationError(
          `Stored byte count (${storedMeta.size}) did not match expected version size (${ver.size_bytes}).`,
          { expected_bytes: ver.size_bytes, observed_bytes: storedMeta.size },
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
      }

      // Verify cryptographic SHA-256 checksum when supplied by the manifest.
      const hasExpectedChecksum = Boolean(ver.sha256);
      if (ver.sha256 && inspect.sha256.toLowerCase() !== ver.sha256.toLowerCase()) {
        throw new ValidationError(
          "Imported file binary failed SHA-256 checksum verification.",
          { expected: ver.sha256, actual: inspect.sha256 },
          "FILES_CHECKSUM_MISMATCH",
        );
      }

      // Revalidate owner session and Files enabled state before committing.
      if (opts.isSessionValid && !(await opts.isSessionValid())) {
        throw new AppError("UNAUTHORIZED", "Session was revoked during restore.");
      }
      if (!this.deps.isEnabled()) {
        throw new AppError("FORBIDDEN", "Restoring binary content was disabled during transfer.", undefined, undefined, "FILES_DISABLED");
      }

      const detectedMime = sniffMime(inspect.prefix, ver.declared_mime, file.name);
      this.deps.quota.recordStorageOk();

      // Atomic commit with strict attempt, version, file, and capability fencing.
      const commitOutcome = this.deps.db.transaction(() => {
        const curAttempt = this.deps.db.one<RestoreAttemptRow>(`SELECT * FROM tal_file_restore_attempts WHERE id = ?`, attempt.id);
        const curVer = this.deps.files.getVersionRow(versionId);
        const curFile = this.deps.files.getRow(ver.file_id);
        const ts = this.nowIso();

        const eligible =
          this.deps.isEnabled()
          && curAttempt?.state === "receiving"
          && curVer?.state === "missing"
          && curFile !== null
          && curFile.state !== "purging";

        if (!eligible) {
          if (curAttempt && curAttempt.state === "receiving") {
            const { changes } = this.deps.db.run(
              `UPDATE tal_file_restore_attempts
               SET state = 'failed', reserved_bytes = 0, observed_bytes = ?, etag = ?, sha256 = ?, last_error = 'Restore fenced at commit', updated_at = ?
               WHERE id = ? AND state = 'receiving'`,
              inspect.observedBytes,
              storedMeta.etag,
              inspect.sha256,
              ts,
              attempt.id,
            );
            if (changes > 0 && curAttempt.reserved_bytes > 0) {
              this.deps.quota.releaseRestoreReservation(curAttempt.reserved_bytes);
            }
          }
          this.deps.quota.enqueueCleanup(attempt.object_key, "superseded_restore_attempt", storedMeta.size);
          if (curVer?.state === "ready" && curVer.sha256 && curVer.sha256.toLowerCase() === inspect.sha256.toLowerCase()) {
            return { kind: "reused" as const, sha256: curVer.sha256, size: curVer.size_bytes };
          }
          return { kind: "conflict" as const };
        }

        const { changes: verChanges } = this.deps.db.run(
          `UPDATE tal_file_versions
           SET object_key = ?, detected_mime = ?, etag = ?, sha256 = ?, state = 'ready'
           WHERE id = ? AND state = 'missing'`,
          attempt.object_key,
          detectedMime,
          storedMeta.etag,
          inspect.sha256,
          ver.id,
        );
        if (verChanges === 0) {
          const { changes } = this.deps.db.run(
            `UPDATE tal_file_restore_attempts SET state = 'failed', reserved_bytes = 0, updated_at = ? WHERE id = ? AND state = 'receiving'`,
            ts,
            attempt.id,
          );
          if (changes > 0 && curAttempt.reserved_bytes > 0) {
            this.deps.quota.releaseRestoreReservation(curAttempt.reserved_bytes);
          }
          this.deps.quota.enqueueCleanup(attempt.object_key, "superseded_restore_attempt", storedMeta.size);
          return { kind: "conflict" as const };
        }

        if (curFile.current_version_id === curVer.id) {
          // Keep the source modification time so a later backup can win the merge.
          this.deps.db.run(`UPDATE tal_files SET state = 'active' WHERE id = ? AND state = 'missing'`, curFile.id);
        }
        this.resolveRestoreTarget(curFile.id);

        const { changes: attChanges } = this.deps.db.run(
          `UPDATE tal_file_restore_attempts
           SET state = 'committed', reserved_bytes = 0, observed_bytes = ?, etag = ?, sha256 = ?, detected_mime = ?, updated_at = ?
           WHERE id = ? AND state = 'receiving'`,
          inspect.observedBytes,
          storedMeta.etag,
          inspect.sha256,
          detectedMime,
          ts,
          attempt.id,
        );
        if (attChanges > 0) {
          this.deps.quota.commitRestore(curAttempt.reserved_bytes, storedMeta.size);
        }
        return { kind: "restored" as const, sha256: inspect.sha256, size: storedMeta.size };
      });

      if (commitOutcome.kind === "conflict") {
        this.deps.onCleanupScheduled?.();
        throw new AppError("CONFLICT", "Staged version changed or became unavailable during restore.", undefined, undefined, "FILES_SOURCE_UNAVAILABLE");
      }
      if (commitOutcome.kind === "reused") {
        this.deps.onCleanupScheduled?.();
      }
      return {
        version_id: ver.id,
        reused: commitOutcome.kind === "reused",
        verified: hasExpectedChecksum,
        sha256: commitOutcome.sha256,
        size_bytes: commitOutcome.size,
      };
    } catch (error) {
      if (verified) await verified.abort(error);
      if (putPromise) await putPromise.catch(() => {});
      const isApp = error instanceof AppError;
      if (putStarted && !isApp) this.deps.quota.recordStorageDegraded();
      const message = isApp ? error.message : putStarted ? "Failed to restore file binary." : "Failed to initialize restore stream.";

      this.deps.db.transaction(() => {
        const curAttempt = this.deps.db.one<RestoreAttemptRow>(`SELECT * FROM tal_file_restore_attempts WHERE id = ?`, attempt.id);
        const ts = this.nowIso();
        if (curAttempt && curAttempt.state === "receiving") {
          const { changes } = this.deps.db.run(
            `UPDATE tal_file_restore_attempts SET state = 'failed', reserved_bytes = 0, last_error = ?, updated_at = ? WHERE id = ? AND state = 'receiving'`,
            message.slice(0, 240),
            ts,
            attempt.id,
          );
          if (changes > 0 && curAttempt.reserved_bytes > 0) {
            this.deps.quota.releaseRestoreReservation(curAttempt.reserved_bytes);
          }
        }
        // Only enqueue cleanup for physical objects that may actually exist (storage.put was started).
        if (putStarted) {
          this.deps.quota.enqueueCleanup(attempt.object_key, "failed_restore_attempt", ver.size_bytes);
        }
      });
      if (putStarted) this.deps.onCleanupScheduled?.();
      if (isApp) throw error;
      if (!putStarted) {
        throw new ValidationError("Restore stream could not be initialized. Retry this file.", undefined, "FILES_UPLOAD_INVALID_STREAM");
      }
      throw new AppError("SERVICE_UNAVAILABLE", "Storage transfer failed during restore. Retry this file.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
    }
  }

  /** Cancels active restore attempts for a file being purged, releasing reservations and queueing cleanup. */
  cancelRestoresForFile(fileId: string): number {
    const ts = this.nowIso();
    const active = this.deps.db.all<RestoreAttemptRow>(
      `SELECT * FROM tal_file_restore_attempts WHERE file_id = ? AND state IN ('reserved','receiving','stored')`,
      fileId,
    );
    let count = 0;
    for (const att of active) {
      const { changes } = this.deps.db.run(
        `UPDATE tal_file_restore_attempts SET state = 'cancelled', reserved_bytes = 0, updated_at = ?
         WHERE id = ? AND state IN ('reserved','receiving','stored')`,
        ts,
        att.id,
      );
      if (changes > 0) {
        if (att.reserved_bytes > 0) this.deps.quota.releaseRestoreReservation(att.reserved_bytes);
        this.deps.quota.enqueueCleanup(att.object_key, "purge_cancelled_restore", att.observed_bytes ?? att.reserved_bytes);
        count++;
      }
    }
    return count;
  }

  private expireStaleRestoreAttemptsInternal(atIso = this.nowIso()): number {
    const expired = this.deps.db.all<RestoreAttemptRow>(
      `SELECT * FROM tal_file_restore_attempts
       WHERE state IN ('reserved','receiving','stored') AND lease_expires_at <= ?
       LIMIT 50`,
      atIso,
    );
    let count = 0;
    for (const att of expired) {
      const { changes } = this.deps.db.run(
        `UPDATE tal_file_restore_attempts SET state = 'expired', reserved_bytes = 0, updated_at = ?
         WHERE id = ? AND state IN ('reserved','receiving','stored')`,
        atIso,
        att.id,
      );
      if (changes > 0) {
        if (att.reserved_bytes > 0) this.deps.quota.releaseRestoreReservation(att.reserved_bytes);
        if (att.state !== "reserved") {
          this.deps.quota.enqueueCleanup(att.object_key, "expired_restore_attempt", att.observed_bytes ?? att.reserved_bytes);
        }
        count++;
      }
    }
    return count;
  }

  /** Expires abandoned restore attempts and schedules cleanup for any uncertain physical objects. */
  expireStaleRestoreAttempts(atIso = this.nowIso()): number {
    const count = this.deps.db.transaction(() => this.expireStaleRestoreAttemptsInternal(atIso));
    if (count > 0) this.deps.onCleanupScheduled?.();
    return count;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
