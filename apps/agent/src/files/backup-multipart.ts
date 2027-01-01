import {
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_BACKUP_PART_FORMAT,
  FILE_BACKUP_PART_HARD_MAX_BYTES,
  FILE_BACKUP_PART_MAX_BYTES,
  FILE_BACKUP_PART_MIN_BYTES,
  FILE_LIMITS,
  TALORYS_VERSION,
  canonicalPartRecordsJson,
  fileBackupPartFilename,
  fileBackupPartId,
  utf8ByteLength,
  type FileBackupExportSessionInfo,
  type FileBackupFile,
  type FileBackupFolder,
  type FileBackupLink,
  type FileBackupManifestPart,
  type FileBackupPartDescriptor,
  type FileBackupTotals,
  type FileBackupVersion,
} from "@talorys/shared";
import { type Database, newId } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { type MultipartBackupContext, sha256Utf8, expireStaleBackupSessionsInternal } from "./backup-common";

export { type MultipartBackupContext, expireStaleBackupSessionsInternal } from "./backup-common";
export { commitImportSession } from "./backup-commit";
export {
  type UploadImportPartResult,
  cancelImportSession,
  getImportSession,
  listImportPending,
  startImportSession,
  uploadImportPart,
} from "./backup-staging";

type LinkTablePhase = "task" | "project" | "note" | "message";
const LINK_PHASES: readonly LinkTablePhase[] = ["task", "project", "note", "message"];

type ExportCursor =
  | { phase: "folders"; part_index: number; depth: number; created_at: string; id: string }
  | { phase: "files"; part_index: number; created_at: string; id: string }
  | { phase: "versions"; part_index: number; created_at: string; id: string }
  | { phase: "links"; part_index: number; table: LinkTablePhase; created_at: string; id: string };

interface ExportSessionRow {
  snapshot_id: string;
  pin_id: string | null;
  metadata_only: number;
  part_max_bytes: number;
  catalog_epoch: number;
  exported_at: string;
  status: "active" | "completed" | "cancelled" | "expired" | "invalidated";
  totals_json: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface ExportPartResult {
  part: FileBackupManifestPart;
  partJson: string;
  descriptor: FileBackupPartDescriptor;
  nextCursor: string | null;
  done: boolean;
}

const SQL_BATCH_SIZE = 128;

function encodeCursor(cursor: ExportCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): ExportCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ExportCursor>;
    if (!parsed || typeof parsed !== "object") throw new Error("invalid");
    if (typeof parsed.part_index !== "number" || !Number.isInteger(parsed.part_index) || parsed.part_index < 1) {
      throw new Error("part_index");
    }
    if (parsed.phase === "folders") {
      if (
        typeof parsed.depth !== "number"
        || !Number.isInteger(parsed.depth)
        || typeof parsed.created_at !== "string"
        || typeof parsed.id !== "string"
      ) {
        throw new Error("folders");
      }
      return parsed as ExportCursor;
    }
    if (parsed.phase === "files" || parsed.phase === "versions") {
      if (typeof parsed.created_at !== "string" || typeof parsed.id !== "string") throw new Error("files/versions");
      return parsed as ExportCursor;
    }
    if (parsed.phase === "links") {
      if (
        !LINK_PHASES.includes(parsed.table as LinkTablePhase)
        || typeof parsed.created_at !== "string"
        || typeof parsed.id !== "string"
      ) {
        throw new Error("links");
      }
      return parsed as ExportCursor;
    }
    throw new Error("phase");
  } catch {
    throw new ValidationError("Invalid backup export cursor.");
  }
}

function currentCatalogEpoch(db: Database): number {
  const row = db.one<{ epoch: number }>(`SELECT epoch FROM tal_file_catalog_epoch WHERE id = 1`);
  if (row) return row.epoch;
  db.run(`INSERT OR IGNORE INTO tal_file_catalog_epoch (id, epoch) VALUES (1, 1)`);
  return db.one<{ epoch: number }>(`SELECT epoch FROM tal_file_catalog_epoch WHERE id = 1`)?.epoch ?? 1;
}

function queryTotals(db: Database): FileBackupTotals {
  const folders = db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_folders`)?.c ?? 0;
  const files =
    db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_files WHERE state IN ('active','trashed','missing')`)?.c ?? 0;
  const verAgg =
    db.one<{
      total: number;
      ready: number;
      missing: number;
      unverified: number;
      ready_bytes: number | null;
    }>(
      `SELECT count(*) AS total,
              coalesce(sum(CASE WHEN v.state = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
              coalesce(sum(CASE WHEN v.state != 'ready' THEN 1 ELSE 0 END), 0) AS missing,
              coalesce(sum(CASE WHEN v.state = 'ready' AND (v.sha256 IS NULL OR length(v.sha256) != 64) THEN 1 ELSE 0 END), 0) AS unverified,
              coalesce(sum(CASE WHEN v.state = 'ready' THEN v.size_bytes ELSE 0 END), 0) AS ready_bytes
       FROM tal_file_versions v
       JOIN tal_files f ON f.id = v.file_id
       WHERE f.state IN ('active','trashed','missing') AND v.state IN ('ready','missing')`,
    ) ?? { total: 0, ready: 0, missing: 0, unverified: 0, ready_bytes: 0 };
  const taskLinks = db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_task_files`)?.c ?? 0;
  const projectLinks = db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_project_files`)?.c ?? 0;
  const noteLinks = db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_note_files`)?.c ?? 0;
  const msgLinks =
    db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_message_files WHERE unavailable = 0 AND file_id IS NOT NULL`)?.c ?? 0;

  return {
    folders,
    files,
    versions: verAgg.total,
    ready_versions: verAgg.ready,
    missing_versions: verAgg.missing,
    unverified_versions: verAgg.unverified,
    links: taskLinks + projectLinks + noteLinks + msgLinks,
    total_binary_bytes: verAgg.ready_bytes ?? 0,
  };
}

/**
 * Estimates a conservative lower bound of the serialized v1 single-file manifest UTF-8 byte size
 * in O(1) Worker memory before materializing all rows.
 */
export function estimateSingleManifestMinBytes(db: Database): number {
  const filesBytes =
    db.one<{ b: number | null }>(
      `SELECT coalesce(sum(length(CAST(name AS BLOB)) + length(CAST(description AS BLOB)) + 190), 0) AS b
       FROM tal_files WHERE state IN ('active','trashed','missing')`,
    )?.b ?? 0;
  const foldersBytes =
    db.one<{ b: number | null }>(`SELECT coalesce(sum(length(CAST(name AS BLOB)) + 140), 0) AS b FROM tal_folders`)?.b ?? 0;
  const versionCount =
    db.one<{ c: number }>(
      `SELECT count(*) AS c FROM tal_file_versions v JOIN tal_files f ON f.id = v.file_id
       WHERE f.state IN ('active','trashed','missing') AND v.state IN ('ready','missing')`,
    )?.c ?? 0;
  const linkCount =
    (db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_task_files`)?.c ?? 0)
    + (db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_project_files`)?.c ?? 0)
    + (db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_note_files`)?.c ?? 0)
    + (db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_message_files WHERE unavailable = 0 AND file_id IS NOT NULL`)?.c ?? 0);
  return filesBytes + foldersBytes + versionCount * 240 + linkCount * 170;
}

// ---------- Multipart Export Sessions ----------

export function startExportSession(
  ctx: MultipartBackupContext,
  opts: { pin?: boolean; metadataOnly?: boolean; partMaxBytes?: number } = {},
): FileBackupExportSessionInfo {
  const metadataOnly = Boolean(opts.metadataOnly);
  const createPin = (opts.pin ?? true) && !metadataOnly;
  const partMaxBytes = Math.min(
    FILE_BACKUP_PART_HARD_MAX_BYTES,
    Math.max(FILE_BACKUP_PART_MIN_BYTES, Math.floor(opts.partMaxBytes ?? FILE_BACKUP_PART_MAX_BYTES)),
  );

  const info = ctx.db.transaction((): FileBackupExportSessionInfo => {
    expireStaleBackupSessionsInternal(ctx);
    const ts = ctx.nowIso();
    const totals = queryTotals(ctx.db);

    if (createPin && totals.unverified_versions > 0) {
      const sample = ctx.db
        .all<{ id: string }>(
          `SELECT v.id FROM tal_file_versions v
           JOIN tal_files f ON f.id = v.file_id
           WHERE f.state IN ('active','trashed','missing') AND v.state = 'ready'
             AND (v.sha256 IS NULL OR length(v.sha256) != 64)
           LIMIT 50`,
        )
        .map((r) => r.id);
      throw new AppError(
        "CONFLICT",
        `Cannot create a verified complete backup because ${totals.unverified_versions} version(s) lack SHA-256 checksums.`,
        { unverified_versions: sample },
      );
    }

    const snapshotId = newId();
    const epoch = currentCatalogEpoch(ctx.db);
    const expiresAt = new Date(Date.parse(ts) + FILE_LIMITS.exportPinTtlMs).toISOString();

    let pinId: string | undefined;
    if (createPin) {
      ctx.jobs.expireExportPins(ts);
      const pinnedCount = ctx.jobs.createExportPinsForAllReady(snapshotId, FILE_LIMITS.exportPinTtlMs);
      if (pinnedCount > 0) pinId = snapshotId;
      ctx.activity.record(
        "file.backup_exported",
        `Started multipart files backup (${totals.files} files, ${totals.versions} versions)`,
      );
    }

    ctx.db.run(
      `INSERT INTO tal_file_export_sessions (
        snapshot_id, pin_id, metadata_only, part_max_bytes, catalog_epoch, exported_at, status, totals_json, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      snapshotId,
      pinId ?? null,
      metadataOnly ? 1 : 0,
      partMaxBytes,
      epoch,
      ts,
      JSON.stringify(totals),
      expiresAt,
      ts,
      ts,
    );

    const initialCursor = encodeCursor({
      phase: "folders",
      part_index: 1,
      depth: -1,
      created_at: "",
      id: "",
    });

    return {
      snapshot_id: snapshotId,
      ...(pinId ? { pin_id: pinId } : {}),
      exported_at: ts,
      app_version: TALORYS_VERSION,
      metadata_only: metadataOnly,
      part_max_bytes: partMaxBytes,
      totals,
      initial_cursor: initialCursor,
      expires_at: expiresAt,
    };
  });

  ctx.onScheduleChanged?.();
  return info;
}

export function exportPart(
  ctx: MultipartBackupContext,
  snapshotId: string,
  cursorRaw?: string | null,
): ExportPartResult {
  const cursor: ExportCursor = cursorRaw
    ? decodeCursor(cursorRaw)
    : { phase: "folders", part_index: 1, depth: -1, created_at: "", id: "" };

  let invalidatedCleanup = false;

  const txOutcome = ctx.db.transaction((): { ok: true; data: ExportPartResult } | { ok: false; error: AppError } => {
    const session = ctx.db.one<ExportSessionRow>(
      `SELECT * FROM tal_file_export_sessions WHERE snapshot_id = ?`,
      snapshotId,
    );
    if (!session) throw new NotFoundError("Backup export session not found.");
    const ts = ctx.nowIso();

    if (session.status === "invalidated") {
      return {
        ok: false,
        error: new AppError(
          "CONFLICT",
          "Library changed during backup export. Restart the backup.",
          undefined,
          undefined,
          "FILES_EXPORT_SNAPSHOT_CHANGED",
        ),
      };
    }
    if (session.status !== "active" || session.expires_at <= ts) {
      if (session.status === "active" && session.expires_at <= ts) {
        ctx.db.run(
          `UPDATE tal_file_export_sessions SET status = 'expired', updated_at = ? WHERE snapshot_id = ?`,
          ts,
          snapshotId,
        );
        if (session.pin_id) {
          ctx.jobs.releaseExportPin(session.pin_id);
          invalidatedCleanup = true;
        }
      }
      return {
        ok: false,
        error: new AppError(
          "CONFLICT",
          "Backup export session expired or is no longer active.",
          undefined,
          undefined,
          "FILES_EXPORT_PINNED",
        ),
      };
    }

    const epoch = currentCatalogEpoch(ctx.db);
    if (epoch !== session.catalog_epoch) {
      ctx.db.run(
        `UPDATE tal_file_export_sessions SET status = 'invalidated', updated_at = ? WHERE snapshot_id = ?`,
        ts,
        snapshotId,
      );
      if (session.pin_id) {
        ctx.jobs.releaseExportPin(session.pin_id);
        invalidatedCleanup = true;
      }
      return {
        ok: false,
        error: new AppError(
          "CONFLICT",
          "Library changed during backup export. Restart the backup.",
          undefined,
          undefined,
          "FILES_EXPORT_SNAPSHOT_CHANGED",
        ),
      };
    }

    const partMaxBytes = session.part_max_bytes;
    const partIndex = cursor.part_index;
    const partId = fileBackupPartId(partIndex);
    const records: FileBackupManifestPart["records"] = {
      folders: [],
      files: [],
      versions: [],
      links: [],
    };

    const envelopeTemplate: FileBackupManifestPart = {
      format: FILE_BACKUP_PART_FORMAT,
      version: FILE_BACKUP_MULTIPART_VERSION,
      snapshot_id: session.snapshot_id,
      part_index: partIndex,
      part_id: partId,
      exported_at: session.exported_at,
      app_version: TALORYS_VERSION,
      metadata_only: session.metadata_only === 1,
      records: { folders: [], files: [], versions: [], links: [] },
      counts: { folders: 9999999, files: 9999999, versions: 9999999, links: 9999999 },
      records_sha256: "0".repeat(64),
    };
    let usedBytes = utf8ByteLength(JSON.stringify(envelopeTemplate));
    let totalInPart = 0;

    const tryPush = <T>(arr: T[], item: T): boolean => {
      const serialized = JSON.stringify(item);
      const needed = utf8ByteLength(serialized) + (arr.length > 0 ? 1 : 0);
      if (usedBytes + needed > partMaxBytes) {
        if (totalInPart === 0) {
          throw new ValidationError(
            `A single backup record (${needed} UTF-8 bytes) exceeds part_max_bytes (${partMaxBytes}).`,
          );
        }
        return false;
      }
      arr.push(item);
      usedBytes += needed;
      totalInPart++;
      return true;
    };

    let cur: ExportCursor | null = cursor;
    let partFull = false;

    while (cur && !partFull) {
      const activeCur: ExportCursor = cur;
      if (activeCur.phase === "folders") {
        const rows: (FileBackupFolder & { depth: number })[] = ctx.db.all<FileBackupFolder & { depth: number }>(
          `WITH RECURSIVE tree(id, depth) AS (
             SELECT id, 0 FROM tal_folders WHERE parent_id IS NULL
             UNION ALL
             SELECT f.id, t.depth + 1 FROM tal_folders f JOIN tree t ON f.parent_id = t.id WHERE t.depth < ?
           )
           SELECT f.id, f.parent_id, f.name, f.created_at, f.updated_at, coalesce(t.depth, 999) AS depth
           FROM tal_folders f LEFT JOIN tree t ON t.id = f.id
           WHERE (coalesce(t.depth, 999) > ?)
              OR (coalesce(t.depth, 999) = ? AND f.created_at > ?)
              OR (coalesce(t.depth, 999) = ? AND f.created_at = ? AND f.id > ?)
           ORDER BY coalesce(t.depth, 999) ASC, f.created_at ASC, f.id ASC
           LIMIT ?`,
          FILE_LIMITS.maxFolderDepth + 2,
          activeCur.depth,
          activeCur.depth,
          activeCur.created_at,
          activeCur.depth,
          activeCur.created_at,
          activeCur.id,
          SQL_BATCH_SIZE,
        );
        for (const row of rows) {
          const item: FileBackupFolder = {
            id: row.id,
            parent_id: row.parent_id,
            name: row.name,
            created_at: row.created_at,
            updated_at: row.updated_at,
          };
          if (!tryPush(records.folders, item)) {
            partFull = true;
            break;
          }
          cur = {
            phase: "folders",
            part_index: partIndex,
            depth: row.depth,
            created_at: row.created_at,
            id: row.id,
          };
        }
        if (!partFull && rows.length < SQL_BATCH_SIZE) {
          cur = { phase: "files", part_index: partIndex, created_at: "", id: "" };
        }
      } else if (activeCur.phase === "files") {
        const rows: {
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
        }[] = ctx.db.all<{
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
           FROM tal_files
           WHERE state IN ('active','trashed','missing')
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC
           LIMIT ?`,
          activeCur.created_at,
          activeCur.created_at,
          activeCur.id,
          SQL_BATCH_SIZE,
        );
        for (const row of rows) {
          const item: FileBackupFile = {
            id: row.id,
            folder_id: row.folder_id,
            name: row.name,
            description: row.description,
            favorite: row.favorite === 1,
            current_version_id: row.current_version_id,
            state: row.state,
            created_at: row.created_at,
            updated_at: row.updated_at,
            trashed_at: row.trashed_at,
          };
          if (!tryPush(records.files, item)) {
            partFull = true;
            break;
          }
          cur = { phase: "files", part_index: partIndex, created_at: row.created_at, id: row.id };
        }
        if (!partFull && rows.length < SQL_BATCH_SIZE) {
          cur = { phase: "versions", part_index: partIndex, created_at: "", id: "" };
        }
      } else if (activeCur.phase === "versions") {
        const rows: FileBackupVersion[] = ctx.db.all<FileBackupVersion>(
          `SELECT v.id, v.file_id, v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.sha256, v.state, v.created_at
           FROM tal_file_versions v
           JOIN tal_files f ON f.id = v.file_id
           WHERE f.state IN ('active','trashed','missing') AND v.state IN ('ready','missing')
             AND (v.created_at > ? OR (v.created_at = ? AND v.id > ?))
           ORDER BY v.created_at ASC, v.id ASC
           LIMIT ?`,
          activeCur.created_at,
          activeCur.created_at,
          activeCur.id,
          SQL_BATCH_SIZE,
        );
        for (const row of rows) {
          if (!tryPush(records.versions, row)) {
            partFull = true;
            break;
          }
          cur = { phase: "versions", part_index: partIndex, created_at: row.created_at, id: row.id };
        }
        if (!partFull && rows.length < SQL_BATCH_SIZE) {
          cur = { phase: "links", part_index: partIndex, table: "task", created_at: "", id: "" };
        }
      } else if (activeCur.phase === "links") {
        const rows = queryLinksPage(ctx.db, activeCur.table, activeCur.created_at, activeCur.id, SQL_BATCH_SIZE);
        for (const row of rows) {
          if (!tryPush(records.links, row)) {
            partFull = true;
            break;
          }
          cur = { phase: "links", part_index: partIndex, table: activeCur.table, created_at: row.created_at, id: row.id };
        }
        if (!partFull && rows.length < SQL_BATCH_SIZE) {
          const nextIdx: number = LINK_PHASES.indexOf(activeCur.table) + 1;
          if (nextIdx < LINK_PHASES.length) {
            cur = {
              phase: "links",
              part_index: partIndex,
              table: LINK_PHASES[nextIdx]!,
              created_at: "",
              id: "",
            };
          } else {
            cur = null;
          }
        }
      }
    }

    const done = !partFull && cur === null;
    const nextCursor = done || !cur ? null : encodeCursor({ ...cur, part_index: partIndex + 1 });

    const counts = {
      folders: records.folders.length,
      files: records.files.length,
      versions: records.versions.length,
      links: records.links.length,
    };
    const recordsSha256 = sha256Utf8(canonicalPartRecordsJson(records));
    const part: FileBackupManifestPart = {
      format: FILE_BACKUP_PART_FORMAT,
      version: FILE_BACKUP_MULTIPART_VERSION,
      snapshot_id: session.snapshot_id,
      part_index: partIndex,
      part_id: partId,
      exported_at: session.exported_at,
      app_version: TALORYS_VERSION,
      metadata_only: session.metadata_only === 1,
      records,
      counts,
      records_sha256: recordsSha256,
    };
    const partJson = JSON.stringify(part);
    const byteLength = utf8ByteLength(partJson);
    if (byteLength > partMaxBytes) {
      throw new AppError("INTERNAL_ERROR", `Serialized backup part (${byteLength} bytes) exceeded budget (${partMaxBytes}).`);
    }
    const descriptor: FileBackupPartDescriptor = {
      part_index: partIndex,
      part_id: partId,
      filename: fileBackupPartFilename(partIndex),
      byte_length: byteLength,
      sha256: sha256Utf8(partJson),
      records_sha256: recordsSha256,
      counts,
    };

    return { ok: true, data: { part, partJson, descriptor, nextCursor, done } };
  });

  if (invalidatedCleanup) ctx.onCleanupScheduled?.();
  if (!txOutcome.ok) throw txOutcome.error;
  return txOutcome.data;
}

function queryLinksPage(
  db: Database,
  table: LinkTablePhase,
  createdAt: string,
  id: string,
  limit: number,
): FileBackupLink[] {
  if (table === "task") {
    return db.all<FileBackupLink>(
      `SELECT id, 'task' AS entity_type, task_id AS entity_id, file_id, version_id, created_at
       FROM tal_task_files
       WHERE created_at > ? OR (created_at = ? AND id > ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      createdAt,
      createdAt,
      id,
      limit,
    );
  }
  if (table === "project") {
    return db.all<FileBackupLink>(
      `SELECT id, 'project' AS entity_type, project_id AS entity_id, file_id, version_id, created_at
       FROM tal_project_files
       WHERE created_at > ? OR (created_at = ? AND id > ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      createdAt,
      createdAt,
      id,
      limit,
    );
  }
  if (table === "note") {
    return db.all<FileBackupLink>(
      `SELECT id, 'note' AS entity_type, note_id AS entity_id, file_id, version_id, created_at
       FROM tal_note_files
       WHERE created_at > ? OR (created_at = ? AND id > ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      createdAt,
      createdAt,
      id,
      limit,
    );
  }
  return db.all<FileBackupLink>(
    `SELECT id, 'message' AS entity_type, message_id AS entity_id, file_id, version_id, created_at
     FROM tal_message_files
     WHERE unavailable = 0 AND file_id IS NOT NULL
       AND (created_at > ? OR (created_at = ? AND id > ?))
     ORDER BY created_at ASC, id ASC LIMIT ?`,
    createdAt,
    createdAt,
    id,
    limit,
  );
}

export function cancelExportSession(ctx: MultipartBackupContext, snapshotId: string): boolean {
  let released = 0;
  const cancelled = ctx.db.transaction(() => {
    const session = ctx.db.one<ExportSessionRow>(
      `SELECT * FROM tal_file_export_sessions WHERE snapshot_id = ?`,
      snapshotId,
    );
    if (!session) return false;
    const ts = ctx.nowIso();
    ctx.db.run(
      `UPDATE tal_file_export_sessions SET status = 'cancelled', updated_at = ? WHERE snapshot_id = ? AND status = 'active'`,
      ts,
      snapshotId,
    );
    if (session.pin_id) {
      released = ctx.jobs.releaseExportPin(session.pin_id);
    }
    return true;
  });
  if (released > 0) ctx.onCleanupScheduled?.();
  return cancelled;
}
