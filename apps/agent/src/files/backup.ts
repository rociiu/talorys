import { createHash } from "node:crypto";
import {
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_VERSION,
  FILE_LIMITS,
  TALORYS_VERSION,
  type FileBackupManifest,
  fileBackupManifestSchema,
} from "@talorys/shared";
import { type Database, newId, now } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { allocateFileRevision, normalizeNameKey } from "../db/repositories/folders";
import type { FileRepository } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage } from "./storage";
import { classifyFileFormat, createVerifiedUploadStream, normalizeMime, originalObjectKey, sniffMime } from "./security";

export interface FileBackupImportSummary {
  folders_imported: number;
  files_imported: number;
  versions_reused: number;
  versions_awaiting_binary: number;
  awaiting_version_ids: string[];
  links_imported: number;
  conflicts: { version_id: string; reason: string }[];
}

export interface FileBackupDeps {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
}

/**
 * Complete & metadata-only Files backup/restore with snapshot export pins,
 * SHA-256 verification, fresh server-generated R2 keys on import, and idempotent retries.
 * Never exports raw R2 object keys, credentials, or rebuildable search indexes.
 */
export class FileBackupService {
  constructor(private readonly deps: FileBackupDeps) {}

  /**
   * Builds a consistent Files manifest and optionally places bounded export pins on all
   * ready versions so purge jobs cannot remove them mid-export.
   */
  exportManifest(opts: { createPin?: boolean; metadataOnly?: boolean } = {}): FileBackupManifest {
    return this.deps.db.transaction(() => {
      this.deps.jobs.expireExportPins();
      const snapshotId = newId();
      const exportedAt = now();

      // Parents before children via recursive CTE.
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

      const readyIds = versions.filter((v) => v.state === "ready").map((v) => v.id);
      const missingIds = versions.filter((v) => v.state !== "ready").map((v) => v.id);

      let pinId: string | undefined;
      if (opts.createPin && readyIds.length > 0) {
        pinId = this.deps.jobs.createExportPins(snapshotId, readyIds, FILE_LIMITS.exportPinTtlMs);
      }

      this.deps.activity.record("file.backup_exported", `Exported files manifest (${files.length} files, ${versions.length} versions)`);

      return {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_VERSION,
        snapshot_id: snapshotId,
        ...(pinId ? { pin_id: pinId } : {}),
        exported_at: exportedAt,
        app_version: TALORYS_VERSION,
        metadata_only: opts.metadataOnly ?? false,
        folders,
        files: files.map((f) => ({ ...f, favorite: f.favorite === 1 })),
        versions,
        links,
        missing_versions: missingIds,
      };
    });
  }

  cancelExportPin(pinId: string): number {
    return this.deps.jobs.releaseExportPin(pinId);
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
    this.deps.quota.recordOp("class_b", 1);
    const obj = await storage.get(ver.object_key);
    if (!obj) {
      throw new AppError("NOT_FOUND", "Original binary object is missing in storage.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    return {
      body: obj.body,
      size: obj.size,
      mimeType: ver.detected_mime,
      sha256: ver.sha256,
      filename: file?.name ?? `${ver.id}.bin`,
    };
  }

  /**
   * Stage 1 of restore: validates manifest, folders, files, versions, and typed links.
   * Reuses identical already-present ready versions; creates missing versions in `missing` state
   * until their verified binaries are uploaded via `importObject()`. Never enables AI processing automatically.
   */
  importManifest(raw: unknown, opts: { inTransaction?: boolean } = {}): FileBackupImportSummary {
    const parsed = fileBackupManifestSchema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZod(parsed.error);
    const manifest = parsed.data;

    // Validate folder parent graph has no cycles and respects max depth before writing.
    const folderMap = new Map(manifest.folders.map((f) => [f.id, f]));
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
        cur = folderMap.get(cur)?.parent_id ?? null;
      }
    }

    // Validate quota headroom for new versions before staging.
    const cfg = this.deps.quota.fileSettings();
    const totalNeeded = manifest.versions.reduce((sum, v) => {
      const existing = this.deps.files.getVersionRow(v.id);
      return existing ? sum : sum + v.size_bytes;
    }, 0);
    if (this.deps.quota.totalManagedBytes() + totalNeeded > cfg.maxStorageBytes) {
      throw new AppError("CONFLICT", "Storage quota is insufficient for this backup.", undefined, undefined, "FILES_QUOTA_EXCEEDED");
    }

    const run = (): FileBackupImportSummary => {
      let foldersImported = 0;
      let filesImported = 0;
      let versionsReused = 0;
      const awaiting = new Set<string>();
      let linksImported = 0;
      const conflicts: { version_id: string; reason: string }[] = [];
      const ts = now();

      // 1. Folders (parents first).
      const orderedFolders = [...manifest.folders].sort((a, b) => {
        const depthOf = (id: string | null) => {
          let d = 0;
          let c = id;
          while (c && d <= FILE_LIMITS.maxFolderDepth) {
            d++;
            c = folderMap.get(c)?.parent_id ?? null;
          }
          return d;
        };
        return depthOf(a.parent_id) - depthOf(b.parent_id);
      });
      for (const f of orderedFolders) {
        if (this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.id)) continue;
        const parentId = f.parent_id && this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.parent_id) ? f.parent_id : null;
        const nameKey = normalizeNameKey(f.name);
        // Avoid sibling collision by skipping conflicting sibling name rather than failing partial merge.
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

      // 2. Files (metadata starts in `missing` if no verified binary exists locally yet; never overwrites newer local edits).
      for (const f of manifest.files) {
        const existing = this.deps.files.getRow(f.id);
        if (existing) {
          // Never overwrite a newer local edit.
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
          filesImported++;
          continue;
        }
        const folderId = f.folder_id && this.deps.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.folder_id) ? f.folder_id : null;
        const rev = allocateFileRevision(this.deps.db);
        // Imported files with no verified local binary start in 'missing' (or 'trashed' if trashed in backup).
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
          f.current_version_id,
          initialState,
          rev,
          f.created_at,
          f.updated_at,
          f.trashed_at,
        );
        filesImported++;
      }

      // 3. Immutable versions (reuse identical verified versions; report immutable collisions explicitly).
      const installationId = this.deps.getStorage()?.installationId ?? "local";
      for (const v of manifest.versions) {
        const parent = this.deps.files.getRow(v.file_id);
        if (!parent || parent.state === "purging") {
          conflicts.push({ version_id: v.id, reason: "file_unavailable" });
          continue;
        }
        const existing = this.deps.files.getVersionRow(v.id);
        if (existing) {
          if (existing.file_id !== v.file_id || existing.size_bytes !== v.size_bytes || (existing.sha256 && v.sha256 && existing.sha256 !== v.sha256)) {
            conflicts.push({ version_id: v.id, reason: "immutable_version_collision" });
          } else if (existing.state === "ready") {
            versionsReused++;
          } else {
            awaiting.add(v.id);
          }
          continue;
        }
        // Generate a brand-new installation-scoped key; NEVER accept object keys from backups.
        const freshKey = originalObjectKey(installationId, v.file_id, v.id, newId());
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
          v.sha256,
          v.created_at,
        );
        const policy = classifyFileFormat(v.detected_mime, v.declared_mime);
        // Never automatically trigger AI processing on imported content.
        this.deps.db.run(
          `INSERT OR IGNORE INTO tal_file_documents (version_id, active_generation, status, updated_at) VALUES (?, 0, ?, ?)`,
          v.id,
          policy.extractMode === "none" ? "unsupported" : "not_processed",
          ts,
        );
        awaiting.add(v.id);
      }

      // If a file's current version was already reused and ready locally, ensure file state is active (unless trashed).
      for (const f of manifest.files) {
        if (f.state === "active" && f.current_version_id) {
          const curVer = this.deps.files.getVersionRow(f.current_version_id);
          if (curVer?.state === "ready") {
            this.deps.db.run(`UPDATE tal_files SET state = 'active' WHERE id = ? AND state = 'missing'`, f.id);
          }
        }
      }

      // 4. Typed relationships (only when both parent and file/version exist; idempotent).
      for (const link of manifest.links) {
        if (!this.deps.files.getRow(link.file_id)) continue;
        if (link.version_id && !this.deps.files.getVersionForFile(link.file_id, link.version_id)) continue;

        if (link.entity_type === "task") {
          if (!this.deps.db.one(`SELECT 1 FROM tal_tasks WHERE id = ?`, link.entity_id)) continue;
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
          if (!this.deps.db.one(`SELECT 1 FROM tal_projects WHERE id = ?`, link.entity_id)) continue;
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
          if (!this.deps.db.one(`SELECT 1 FROM tal_notes WHERE id = ?`, link.entity_id)) continue;
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_note_files (id, note_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "message" && link.version_id) {
          if (!this.deps.db.one(`SELECT 1 FROM tal_messages WHERE id = ?`, link.entity_id)) continue;
          const { changes } = this.deps.db.run(
            `INSERT OR IGNORE INTO tal_message_files (id, message_id, file_id, version_id, unavailable, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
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
        links_imported: linksImported,
        conflicts,
      };
    };
    return opts.inTransaction ? run() : this.deps.db.transaction(run);
  }

  /**
   * Stage 2 of restore: streams a binary object for a staged `missing` version, verifies exact size
   * and expected SHA-256 digest against the manifest, writes under a fresh managed key, and activates the version.
   */
  async importObject(versionId: string, body: ReadableStream<Uint8Array> | null): Promise<{
    version_id: string;
    reused: boolean;
    sha256: string;
    size_bytes: number;
  }> {
    const storage = this.deps.getStorage();
    if (!storage) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    const ver = this.deps.files.getVersionRow(versionId);
    if (!ver) throw new NotFoundError("Staged version not found. Import the manifest first.");
    const file = this.deps.files.requireRow(ver.file_id);

    if (file.state === "purging" || ver.state === "purging") {
      throw new AppError("CONFLICT", "Cannot restore a file being purged.");
    }

    // Idempotent retry: already verified & ready locally.
    if (ver.state === "ready") {
      return { version_id: ver.id, reused: true, sha256: ver.sha256 ?? "", size_bytes: ver.size_bytes };
    }

    const freshKey = originalObjectKey(storage.installationId, ver.file_id, ver.id, newId());
    const verified = createVerifiedUploadStream(body, ver.size_bytes, FILE_LIMITS.maxOriginalBytes);

    this.deps.quota.recordOp("class_a", 1);
    let storedMeta: Awaited<ReturnType<FileStorage["put"]>>;
    let inspect: Awaited<typeof verified.done>;
    try {
      [storedMeta, inspect] = await Promise.all([
        storage.put(freshKey, verified.readable, { contentType: ver.declared_mime, onlyIfAbsent: true }),
        verified.done,
      ]);
    } catch (error) {
      this.deps.jobs.enqueueCleanup(freshKey, "failed_backup_import", ver.size_bytes);
      throw error;
    }

    // Verify cryptographic SHA-256 checksum if the manifest supplied one.
    if (ver.sha256 && inspect.sha256.toLowerCase() !== ver.sha256.toLowerCase()) {
      await storage.delete(freshKey).catch(() => {
        this.deps.jobs.enqueueCleanup(freshKey, "checksum_mismatch_import", storedMeta.size);
      });
      throw new ValidationError(
        "Imported file binary failed SHA-256 checksum verification.",
        { expected: ver.sha256, actual: inspect.sha256 },
      );
    }

    const detectedMime = sniffMime(inspect.prefix, ver.declared_mime, file.name);
    this.deps.quota.recordStorageOk();

    const outcome = this.deps.db.transaction(() => {
      const cur = this.deps.files.getVersionRow(versionId);
      if (cur?.state !== "missing" || cur.object_key !== ver.object_key) {
        this.deps.jobs.enqueueCleanup(freshKey, "superseded_backup_import", storedMeta.size);
        return cur?.state === "ready" && cur.sha256 === inspect.sha256 ? "reused" : "unavailable";
      }
      this.deps.db.run(
        `UPDATE tal_file_versions SET object_key = ?, detected_mime = ?, etag = ?, sha256 = ?, state = 'ready' WHERE id = ?`,
        freshKey,
        detectedMime,
        storedMeta.etag,
        inspect.sha256,
        ver.id,
      );
      if (file.current_version_id === ver.id) {
        this.deps.db.run(`UPDATE tal_files SET state = 'active', updated_at = ? WHERE id = ? AND state = 'missing'`, now(), file.id);
      }
      this.deps.quota.recomputeLedger(true);
      return "restored";
    });
    if (outcome === "unavailable") throw new AppError("CONFLICT", "Staged version changed during restore.");

    return {
      version_id: ver.id,
      reused: outcome === "reused",
      sha256: inspect.sha256,
      size_bytes: storedMeta.size,
    };
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
