import {
  FILE_BACKUP_IMPORT_RETENTION_MS,
  FILE_LIMITS,
  manifestDigestInput,
  type FileBackupLink,
} from "@talorys/shared";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { allocateFileRevision, normalizeNameKey } from "../db/repositories/folders";
import { classifyFileFormat, normalizeMime } from "./security";
import type { FileBackupImportSummary } from "./backup";
import { type MultipartBackupContext, type ImportSessionRow, sha256Utf8 } from "./backup-common";

const COMMIT_PAGE_SIZE = 250;
const INLINE_ID_CAP = 1000;
const INLINE_ISSUE_CAP = 100;

export function commitImportSession(
  ctx: MultipartBackupContext,
  sessionId: string,
): { imported: FileBackupImportSummary; session_id: string } {
  const preRow = ctx.db.one<ImportSessionRow>(`SELECT * FROM tal_file_import_sessions WHERE id = ?`, sessionId);
  if (!preRow) throw new NotFoundError("Restore session not found.");
  if (preRow.status === "committed" && preRow.summary_json) {
    return { imported: JSON.parse(preRow.summary_json) as FileBackupImportSummary, session_id: sessionId };
  }
  if (preRow.metadata_only === 0) {
    ctx.requireWritableStorage();
  }

  const txOutcome = ctx.db.transaction((): { ok: true; data: FileBackupImportSummary } | { ok: false; error: AppError } => {
    const session = ctx.db.one<ImportSessionRow>(`SELECT * FROM tal_file_import_sessions WHERE id = ?`, sessionId);
    if (!session) throw new NotFoundError("Restore session not found.");
    if (session.status === "committed" && session.summary_json) {
      return { ok: true, data: JSON.parse(session.summary_json) as FileBackupImportSummary };
    }
    const ts = ctx.nowIso();
    if (session.status !== "staging") {
      throw new AppError("CONFLICT", `Restore session is ${session.status} and cannot be committed.`);
    }
    if (session.expires_at <= ts) {
      ctx.db.run(`DELETE FROM tal_file_import_sessions WHERE id = ?`, sessionId);
      return {
        ok: false,
        error: new AppError("CONFLICT", "Restore session expired. Start a new restore session."),
      };
    }

    // 1. Verify every part 1..total_parts is present and matches manifest_sha256.
    const uploadedParts = ctx.db.all<{
      part_index: number;
      part_id: string;
      records_sha256: string;
      folder_count: number;
      file_count: number;
      version_count: number;
      link_count: number;
    }>(
      `SELECT part_index, part_id, records_sha256, folder_count, file_count, version_count, link_count
       FROM tal_file_import_parts WHERE session_id = ? ORDER BY part_index ASC`,
      sessionId,
    );
    const uploadedIndices = new Set(uploadedParts.map((p) => p.part_index));
    const missingPartIndices: number[] = [];
    for (let i = 1; i <= session.total_parts; i++) {
      if (!uploadedIndices.has(i)) missingPartIndices.push(i);
    }
    if (missingPartIndices.length > 0) {
      throw new AppError(
        "CONFLICT",
        `Cannot commit restore: missing ${missingPartIndices.length} manifest part(s).`,
        { missing_part_indices: missingPartIndices },
        undefined,
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }

    const computedManifestSha = sha256Utf8(
      manifestDigestInput(
        uploadedParts.map((p) => ({
          part_index: p.part_index,
          part_id: p.part_id,
          records_sha256: p.records_sha256,
          counts: {
            folders: p.folder_count,
            files: p.file_count,
            versions: p.version_count,
            links: p.link_count,
          },
        })),
      ),
    );
    if (computedManifestSha !== session.manifest_sha256) {
      throw new ValidationError(
        "Uploaded backup parts failed aggregate manifest_sha256 verification.",
        undefined,
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }

    // 2. Cross-part current_version_id validation in a single SQL query (O(1) Worker memory).
    const badPointer = ctx.db.one<{
      file_id: string;
      current_version_id: string;
      staged_owner: string | null;
      local_owner: string | null;
    }>(
      `SELECT f.id AS file_id, f.current_version_id, sv.file_id AS staged_owner, lv.file_id AS local_owner
       FROM tal_file_import_files f
       LEFT JOIN tal_file_import_versions sv ON sv.session_id = f.session_id AND sv.id = f.current_version_id
       LEFT JOIN tal_file_versions lv ON lv.id = f.current_version_id
       WHERE f.session_id = ?
         AND f.current_version_id IS NOT NULL
         AND (
           (sv.id IS NOT NULL AND sv.file_id != f.id)
           OR (sv.id IS NULL AND (lv.id IS NULL OR lv.file_id != f.id))
         )
       LIMIT 1`,
      sessionId,
    );
    if (badPointer) {
      const reasonMsg =
        badPointer.staged_owner && badPointer.staged_owner !== badPointer.file_id
          ? `File ${badPointer.file_id} points to current_version_id ${badPointer.current_version_id} belonging to another file.`
          : `File ${badPointer.file_id} references invalid current_version_id ${badPointer.current_version_id}.`;
      throw new ValidationError(reasonMsg, undefined, "FILES_VERSION_MISMATCH");
    }

    // 3. Cross-part folder graph validation (no cycles, depth <= maxFolderDepth, combining staged + live folders).
    const stagedFolderParents = new Map<string, string | null>();
    for (const row of ctx.db.iterate<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM tal_file_import_folders WHERE session_id = ?`,
      sessionId,
    )) {
      stagedFolderParents.set(row.id, row.parent_id);
    }
    const localParentOf = (id: string): string | null =>
      ctx.db.one<{ parent_id: string | null }>(`SELECT parent_id FROM tal_folders WHERE id = ?`, id)?.parent_id ?? null;

    const folderDepth = new Map<string, number>();
    for (const [id, parentId] of stagedFolderParents) {
      let depth = 0;
      let cur: string | null = parentId;
      const seen = new Set<string>([id]);
      while (cur) {
        if (seen.has(cur)) {
          throw new ValidationError("Backup contains a folder cycle across manifest parts.", undefined, "FILES_FOLDER_CYCLE");
        }
        seen.add(cur);
        depth++;
        if (depth > FILE_LIMITS.maxFolderDepth) {
          throw new ValidationError("Backup exceeds maximum folder depth.", undefined, "FILES_FOLDER_DEPTH");
        }
        cur = stagedFolderParents.has(cur) ? (stagedFolderParents.get(cur) ?? null) : localParentOf(cur);
      }
      folderDepth.set(id, depth);
    }

    // 4. Expire stale restore attempts & validate file/version count caps and storage quota BEFORE any live write.
    ctx.expireStaleRestoreAttemptsInternal(ts);
    const ledger = ctx.quota.ledger();
    const newFileCount =
      ctx.db.one<{ c: number }>(
        `SELECT count(*) AS c FROM tal_file_import_files sf
         WHERE sf.session_id = ? AND NOT EXISTS (SELECT 1 FROM tal_files lf WHERE lf.id = sf.id)`,
        sessionId,
      )?.c ?? 0;
    if (ledger.file_count + ledger.reserved_files + newFileCount > FILE_LIMITS.maxFiles) {
      throw new AppError(
        "CONFLICT",
        `Importing this backup would exceed the maximum file limit (${FILE_LIMITS.maxFiles}).`,
        { max: FILE_LIMITS.maxFiles },
        undefined,
        "FILES_COUNT_LIMIT",
      );
    }
    const newVerAgg =
      ctx.db.one<{ c: number; b: number | null }>(
        `SELECT count(*) AS c, coalesce(sum(sv.size_bytes), 0) AS b
         FROM tal_file_import_versions sv
         WHERE sv.session_id = ? AND NOT EXISTS (SELECT 1 FROM tal_file_versions lv WHERE lv.id = sv.id)`,
        sessionId,
      ) ?? { c: 0, b: 0 };
    if (ledger.version_count + ledger.reserved_versions + newVerAgg.c > FILE_LIMITS.maxVersions) {
      throw new AppError(
        "CONFLICT",
        `Importing this backup would exceed the maximum version limit (${FILE_LIMITS.maxVersions}).`,
        { max: FILE_LIMITS.maxVersions },
        undefined,
        "FILES_COUNT_LIMIT",
      );
    }
    const cfg = ctx.quota.fileSettings();
    if (ctx.quota.totalManagedBytes(ledger) + (newVerAgg.b ?? 0) > cfg.maxStorageBytes) {
      throw new AppError("CONFLICT", "Storage quota is insufficient for this backup.", undefined, undefined, "FILES_QUOTA_EXCEEDED");
    }

    // 5. Apply staged folders parent-before-child by depth (0..maxFolderDepth).
    let foldersImported = 0;
    const foldersByDepth = new Map<number, string[]>();
    for (const [id, d] of folderDepth) {
      const list = foldersByDepth.get(d) ?? [];
      list.push(id);
      foldersByDepth.set(d, list);
    }
    for (let d = 0; d <= FILE_LIMITS.maxFolderDepth; d++) {
      const ids = foldersByDepth.get(d);
      if (!ids) continue;
      for (const folderId of ids) {
        if (ctx.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, folderId)) continue;
        const f = ctx.db.one<{
          id: string;
          parent_id: string | null;
          name: string;
          created_at: string;
          updated_at: string;
        }>(`SELECT id, parent_id, name, created_at, updated_at FROM tal_file_import_folders WHERE session_id = ? AND id = ?`, sessionId, folderId);
        if (!f) continue;
        const parentId = f.parent_id && ctx.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.parent_id) ? f.parent_id : null;
        const nameKey = normalizeNameKey(f.name);
        const dup = ctx.db.one(
          `SELECT 1 FROM tal_folders WHERE coalesce(parent_id, '') = coalesce(?, '') AND name_key = ?`,
          parentId,
          nameKey,
        );
        if (dup) continue;
        const rev = allocateFileRevision(ctx.db);
        ctx.db.run(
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
    }

    // 6. Apply staged files in bounded keyset pages (250 rows at a time).
    let filesImported = 0;
    let fileCursor = "";
    for (;;) {
      const page = ctx.db.all<{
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
         FROM tal_file_import_files
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
        sessionId,
        fileCursor,
        COMMIT_PAGE_SIZE,
      );
      if (page.length === 0) break;
      fileCursor = page[page.length - 1]!.id;

      for (const f of page) {
        const stageTarget = (revision: number) => {
          if (!f.current_version_id) {
            ctx.db.run(`DELETE FROM tal_file_restore_targets WHERE file_id = ?`, f.id);
            return;
          }
          ctx.db.run(
            `INSERT OR REPLACE INTO tal_file_restore_targets (file_id, version_id, file_revision) VALUES (?, ?, ?)`,
            f.id,
            f.current_version_id,
            revision,
          );
        };

        const existing = ctx.files.getRow(f.id);
        if (existing) {
          if (existing.state === "purging") continue;
          if (existing.updated_at >= f.updated_at) continue;
          const folderId = f.folder_id && ctx.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.folder_id) ? f.folder_id : null;
          const rev = allocateFileRevision(ctx.db);
          ctx.db.run(
            `UPDATE tal_files SET folder_id = ?, name = ?, name_key = ?, description = ?, favorite = ?, revision = ?, updated_at = ? WHERE id = ?`,
            folderId,
            f.name,
            normalizeNameKey(f.name),
            f.description,
            f.favorite,
            rev,
            f.updated_at,
            f.id,
          );
          stageTarget(rev);
          filesImported++;
          continue;
        }

        const folderId = f.folder_id && ctx.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, f.folder_id) ? f.folder_id : null;
        const rev = allocateFileRevision(ctx.db);
        const initialState = f.state === "trashed" ? "trashed" : "missing";
        ctx.db.run(
          `INSERT INTO tal_files (
            id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at, trashed_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          f.id,
          folderId,
          f.name,
          normalizeNameKey(f.name),
          f.description,
          f.favorite,
          initialState,
          rev,
          f.created_at,
          f.updated_at,
          f.trashed_at,
        );
        stageTarget(rev);
        filesImported++;
      }
    }

    // 7. Apply staged versions in bounded keyset pages (250 rows at a time).
    let versionsReused = 0;
    let awaitingCount = 0;
    let unverifiedCount = 0;
    let knownMissingSourceCount = 0;
    let conflictsCount = 0;
    const awaitingSample: string[] = [];
    const unverifiedSample: string[] = [];
    const conflictsSample: { version_id: string; reason: string }[] = [];

    const recordConflict = (versionId: string, fileId: string, reason: string) => {
      conflictsCount++;
      if (conflictsSample.length < INLINE_ISSUE_CAP) conflictsSample.push({ version_id: versionId, reason });
      ctx.db.run(
        `UPDATE tal_file_import_versions SET state = 'conflict' WHERE session_id = ? AND id = ?`,
        sessionId,
        versionId,
      );
      ctx.db.run(`DELETE FROM tal_file_restore_targets WHERE version_id = ? AND file_id = ?`, versionId, fileId);
    };

    const recordPending = (versionId: string, isUnverified: boolean, isSourceMissing: boolean) => {
      const { changes } = ctx.db.run(
        `INSERT OR IGNORE INTO tal_file_import_pending (session_id, version_id, unverified, source_missing) VALUES (?, ?, ?, ?)`,
        sessionId,
        versionId,
        isUnverified ? 1 : 0,
        isSourceMissing ? 1 : 0,
      );
      if (changes > 0) {
        awaitingCount++;
        if (awaitingSample.length < INLINE_ID_CAP) awaitingSample.push(versionId);
        if (isUnverified) {
          unverifiedCount++;
          if (unverifiedSample.length < INLINE_ID_CAP) unverifiedSample.push(versionId);
        }
        if (isSourceMissing) knownMissingSourceCount++;
      }
    };

    let verCursor = "";
    for (;;) {
      const page = ctx.db.all<{
        id: string;
        file_id: string;
        version_number: number;
        size_bytes: number;
        declared_mime: string;
        detected_mime: string;
        sha256: string | null;
        state: "ready" | "missing" | "conflict";
        created_at: string;
      }>(
        `SELECT id, file_id, version_number, size_bytes, declared_mime, detected_mime, sha256, state, created_at
         FROM tal_file_import_versions
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
        sessionId,
        verCursor,
        COMMIT_PAGE_SIZE,
      );
      if (page.length === 0) break;
      verCursor = page[page.length - 1]!.id;

      for (const v of page) {
        const parent = ctx.files.getRow(v.file_id);
        if (!parent || parent.state === "purging") {
          recordConflict(v.id, v.file_id, parent?.state === "purging" ? "file_purging" : "file_unavailable");
          continue;
        }
        const existing = ctx.files.getVersionRow(v.id);
        if (existing) {
          const shaConflict =
            (existing.sha256 && v.sha256 && existing.sha256.toLowerCase() !== v.sha256.toLowerCase())
            || (existing.sha256 && !v.sha256 && existing.state === "ready");
          if (existing.state === "purging") {
            recordConflict(v.id, v.file_id, "version_purging");
          } else if (existing.file_id !== v.file_id || existing.size_bytes !== v.size_bytes || shaConflict) {
            recordConflict(v.id, v.file_id, "immutable_version_collision");
          } else if (existing.state === "ready") {
            versionsReused++;
          } else {
            recordPending(v.id, !v.sha256 && !existing.sha256, v.state !== "ready");
          }
          continue;
        }

        const numCollision = ctx.db.one<{ id: string }>(
          `SELECT id FROM tal_file_versions WHERE file_id = ? AND version_number = ?`,
          v.file_id,
          v.version_number,
        );
        if (numCollision) {
          recordConflict(v.id, v.file_id, "version_number_collision");
          continue;
        }

        const freshKey = `missing/${v.id}`;
        ctx.db.run(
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
        ctx.db.run(
          `INSERT OR IGNORE INTO tal_file_documents (version_id, active_generation, last_generation, status, updated_at) VALUES (?, 0, 0, ?, ?)`,
          v.id,
          policy.extractMode === "none" ? "unsupported" : "not_processed",
          ts,
        );
        recordPending(v.id, !v.sha256, v.state !== "ready");
      }
    }

    // 8. Resolve staged current_version_id targets safely without hiding valid active local versions.
    let targetCursor = "";
    for (;;) {
      const page = ctx.db.all<{ file_id: string }>(
        `SELECT file_id FROM tal_file_restore_targets
         WHERE file_id > ?
           AND (
             file_id IN (SELECT id FROM tal_file_import_files WHERE session_id = ?)
             OR file_id IN (SELECT file_id FROM tal_file_import_versions WHERE session_id = ?)
           )
         ORDER BY file_id ASC LIMIT ?`,
        targetCursor,
        sessionId,
        sessionId,
        COMMIT_PAGE_SIZE,
      );
      if (page.length === 0) break;
      targetCursor = page[page.length - 1]!.file_id;
      for (const row of page) {
        ctx.resolveRestoreTarget(row.file_id);
      }
    }

    // 9. Apply staged typed links in bounded keyset pages (250 rows at a time).
    let linksImported = 0;
    let skippedLinksCount = 0;
    const skippedLinksSample: { link_id: string; reason: string }[] = [];
    const recordSkippedLink = (linkId: string, reason: string) => {
      skippedLinksCount++;
      if (skippedLinksSample.length < INLINE_ISSUE_CAP) skippedLinksSample.push({ link_id: linkId, reason });
    };

    let linkCursor = "";
    for (;;) {
      const page = ctx.db.all<FileBackupLink>(
        `SELECT id, entity_type, entity_id, file_id, version_id, created_at
         FROM tal_file_import_links
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
        sessionId,
        linkCursor,
        COMMIT_PAGE_SIZE,
      );
      if (page.length === 0) break;
      linkCursor = page[page.length - 1]!.id;

      for (const link of page) {
        const targetFile = ctx.files.getRow(link.file_id);
        if (!targetFile || targetFile.state === "purging") {
          recordSkippedLink(link.id, "file_unavailable");
          continue;
        }
        if (link.version_id) {
          const stagedVer = ctx.db.one<{ state: string }>(
            `SELECT state FROM tal_file_import_versions WHERE session_id = ? AND id = ?`,
            sessionId,
            link.version_id,
          );
          if (stagedVer?.state === "conflict") {
            recordSkippedLink(link.id, "version_conflict");
            continue;
          }
          const ver = ctx.files.getVersionForFile(link.file_id, link.version_id);
          if (!ver || ver.state === "purging") {
            recordSkippedLink(link.id, "version_mismatch_or_unavailable");
            continue;
          }
        }

        if (link.entity_type === "task") {
          if (!ctx.db.one(`SELECT 1 FROM tal_tasks WHERE id = ?`, link.entity_id)) {
            recordSkippedLink(link.id, "target_missing");
            continue;
          }
          const { changes } = ctx.db.run(
            `INSERT OR IGNORE INTO tal_task_files (id, task_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "project") {
          if (!ctx.db.one(`SELECT 1 FROM tal_projects WHERE id = ?`, link.entity_id)) {
            recordSkippedLink(link.id, "target_missing");
            continue;
          }
          const { changes } = ctx.db.run(
            `INSERT OR IGNORE INTO tal_project_files (id, project_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
        } else if (link.entity_type === "note") {
          if (!ctx.db.one(`SELECT 1 FROM tal_notes WHERE id = ?`, link.entity_id)) {
            recordSkippedLink(link.id, "target_missing");
            continue;
          }
          const { changes } = ctx.db.run(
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
            recordSkippedLink(link.id, "message_link_missing_version");
            continue;
          }
          const msg = ctx.db.one<{ conversation_id: string }>(`SELECT conversation_id FROM tal_messages WHERE id = ?`, link.entity_id);
          if (!msg) {
            recordSkippedLink(link.id, "target_missing");
            continue;
          }
          const { changes } = ctx.db.run(
            `INSERT OR IGNORE INTO tal_message_files (id, message_id, file_id, version_id, unavailable, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
            link.id,
            link.entity_id,
            link.file_id,
            link.version_id,
            link.created_at,
          );
          if (changes > 0) linksImported++;
          ctx.db.run(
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
    }

    // 10. Recompute exact quota ledger & drop heavy staged payload rows immediately.
    ctx.quota.recomputeLedger(true);

    const committedSummary: FileBackupImportSummary = {
      folders_imported: foldersImported,
      files_imported: filesImported,
      versions_reused: versionsReused,
      versions_awaiting_binary: awaitingCount,
      awaiting_version_ids: awaitingSample,
      awaiting_truncated: awaitingCount > awaitingSample.length,
      unverified_version_ids: unverifiedSample,
      unverified_count: unverifiedCount,
      known_missing_source_count: knownMissingSourceCount,
      links_imported: linksImported,
      skipped_links: skippedLinksSample,
      skipped_links_count: skippedLinksCount,
      conflicts: conflictsSample,
      conflicts_count: conflictsCount,
    };

    ctx.db.run(`DELETE FROM tal_file_import_folders WHERE session_id = ?`, sessionId);
    ctx.db.run(`DELETE FROM tal_file_import_files WHERE session_id = ?`, sessionId);
    ctx.db.run(`DELETE FROM tal_file_import_versions WHERE session_id = ?`, sessionId);
    ctx.db.run(`DELETE FROM tal_file_import_links WHERE session_id = ?`, sessionId);

    const retentionExpiresAt = new Date(Date.parse(ts) + FILE_BACKUP_IMPORT_RETENTION_MS).toISOString();
    ctx.db.run(
      `UPDATE tal_file_import_sessions
       SET status = 'committed', summary_json = ?, expires_at = ?, updated_at = ?
       WHERE id = ?`,
      JSON.stringify(committedSummary),
      retentionExpiresAt,
      ts,
      sessionId,
    );

    ctx.activity.record(
      "file.backup_imported",
      `Committed multipart files backup (${filesImported} files, ${awaitingCount} awaiting binary)`,
    );

    return { ok: true, data: committedSummary };
  });

  if (!txOutcome.ok) throw txOutcome.error;
  ctx.onScheduleChanged?.();
  return { imported: txOutcome.data, session_id: sessionId };
}
