import { createHash } from "node:crypto";
import {
  BACKUP_MAX_BYTES,
  FILE_BACKUP_IMPORT_RETENTION_MS,
  FILE_BACKUP_IMPORT_SESSION_TTL_MS,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_BACKUP_PART_FORMAT,
  FILE_BACKUP_PART_HARD_MAX_BYTES,
  FILE_BACKUP_PART_MAX_BYTES,
  FILE_BACKUP_PART_MIN_BYTES,
  FILE_LIMITS,
  TALORYS_VERSION,
  canonicalPartRecordsJson,
  fileBackupIndexSchema,
  fileBackupPartFilename,
  fileBackupPartId,
  fileBackupPartSchema,
  manifestDigestInput,
  utf8ByteLength,
  validateFileBackupIndexStructure,
  type FileBackupExportSessionInfo,
  type FileBackupFile,
  type FileBackupFolder,
  type FileBackupImportPendingItem,
  type FileBackupImportPendingPage,
  type FileBackupImportSessionInfo,
  type FileBackupLink,
  type FileBackupManifestIndex,
  type FileBackupManifestPart,
  type FileBackupPartDescriptor,
  type FileBackupTotals,
  type FileBackupVersion,
} from "@talorys/shared";
import { type Database, newId } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { allocateFileRevision, normalizeNameKey } from "../db/repositories/folders";
import type { FileRepository } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import { classifyFileFormat, normalizeMime } from "./security";
import type { FileBackupImportSummary } from "./backup";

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

interface ImportSessionRow {
  id: string;
  snapshot_id: string;
  manifest_sha256: string;
  metadata_only: number;
  total_parts: number;
  index_json: string;
  status: "staging" | "committed" | "cancelled" | "expired" | "failed";
  summary_json: string | null;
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

export interface UploadImportPartResult {
  part_index: number;
  already_uploaded: boolean;
  uploaded_parts: number;
  total_parts: number;
}

export interface MultipartBackupContext {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  nowIso: () => string;
  requireWritableStorage: () => void;
  expireStaleRestoreAttemptsInternal: (atIso?: string) => number;
  resolveRestoreTarget: (fileId: string) => void;
  onCleanupScheduled?: () => void;
  onScheduleChanged?: () => void;
}

const SQL_BATCH_SIZE = 128;
const COMMIT_PAGE_SIZE = 250;
const INLINE_ID_CAP = 1000;
const INLINE_ISSUE_CAP = 100;

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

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

// ---------- Resumable Staged Multipart Import Sessions ----------

function presentImportSession(db: Database, row: ImportSessionRow, resumed?: boolean): FileBackupImportSessionInfo {
  const uploadedRows = db.all<{ part_index: number }>(
    `SELECT part_index FROM tal_file_import_parts WHERE session_id = ? ORDER BY part_index ASC`,
    row.id,
  );
  const uploadedSet = new Set(uploadedRows.map((r) => r.part_index));
  const uploaded: number[] = [];
  const missing: number[] = [];
  for (let i = 1; i <= row.total_parts; i++) {
    if (uploadedSet.has(i)) uploaded.push(i);
    else missing.push(i);
  }
  return {
    session_id: row.id,
    snapshot_id: row.snapshot_id,
    status: row.status,
    ...(resumed !== undefined ? { resumed } : {}),
    total_parts: row.total_parts,
    uploaded_part_indices: uploaded,
    missing_part_indices: missing,
    expires_at: row.expires_at,
  };
}

export function startImportSession(ctx: MultipartBackupContext, rawIndex: unknown): FileBackupImportSessionInfo {
  const parsed = fileBackupIndexSchema.safeParse(rawIndex);
  if (!parsed.success) throw ValidationError.fromZod(parsed.error);
  const index = parsed.data;

  const structureErr = validateFileBackupIndexStructure(index);
  if (structureErr) {
    throw new ValidationError(structureErr, undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }
  const expectedManifestSha = sha256Utf8(manifestDigestInput(index.parts));
  if (expectedManifestSha !== index.manifest_sha256.toLowerCase()) {
    throw new ValidationError(
      "Backup index manifest_sha256 verification failed.",
      { expected: expectedManifestSha, actual: index.manifest_sha256 },
      "FILES_BACKUP_INTEGRITY_ERROR",
    );
  }
  if (!index.metadata_only) {
    ctx.requireWritableStorage();
  }

  const info = ctx.db.transaction((): FileBackupImportSessionInfo => {
    expireStaleBackupSessionsInternal(ctx);
    const ts = ctx.nowIso();
    const expiresAt = new Date(Date.parse(ts) + FILE_BACKUP_IMPORT_SESSION_TTL_MS).toISOString();

    const existing = ctx.db.one<ImportSessionRow>(
      `SELECT * FROM tal_file_import_sessions WHERE snapshot_id = ? AND status = 'staging' AND expires_at > ? LIMIT 1`,
      index.snapshot_id,
      ts,
    );
    if (existing) {
      if (existing.manifest_sha256 !== expectedManifestSha) {
        throw new AppError(
          "CONFLICT",
          "An active restore session already exists for this snapshot with a different manifest checksum.",
          undefined,
          undefined,
          "FILES_BACKUP_INTEGRITY_ERROR",
        );
      }
      ctx.db.run(
        `UPDATE tal_file_import_sessions SET expires_at = ?, updated_at = ? WHERE id = ?`,
        expiresAt,
        ts,
        existing.id,
      );
      return presentImportSession(ctx.db, { ...existing, expires_at: expiresAt }, true);
    }

    const sessionId = newId();
    ctx.db.run(
      `INSERT INTO tal_file_import_sessions (
        id, snapshot_id, manifest_sha256, metadata_only, total_parts, index_json, status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?)`,
      sessionId,
      index.snapshot_id,
      expectedManifestSha,
      index.metadata_only ? 1 : 0,
      index.total_parts,
      JSON.stringify(index),
      expiresAt,
      ts,
      ts,
    );
    const created = ctx.db.one<ImportSessionRow>(`SELECT * FROM tal_file_import_sessions WHERE id = ?`, sessionId)!;
    return presentImportSession(ctx.db, created, false);
  });

  ctx.onScheduleChanged?.();
  return info;
}

export function getImportSession(
  ctx: MultipartBackupContext,
  sessionId: string,
): FileBackupImportSessionInfo & { summary?: FileBackupImportSummary } {
  const row = ctx.db.one<ImportSessionRow>(`SELECT * FROM tal_file_import_sessions WHERE id = ?`, sessionId);
  if (!row) throw new NotFoundError("Restore session not found.");
  const base = presentImportSession(ctx.db, row);
  if (row.summary_json) {
    return { ...base, summary: JSON.parse(row.summary_json) as FileBackupImportSummary };
  }
  return base;
}

export function uploadImportPart(
  ctx: MultipartBackupContext,
  sessionId: string,
  partIndex: number,
  rawBytes: Uint8Array,
): UploadImportPartResult {
  if (!Number.isInteger(partIndex) || partIndex < 1) {
    throw new ValidationError("Invalid part index.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }
  if (rawBytes.byteLength === 0) {
    throw new ValidationError("Backup part body is empty.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }
  if (rawBytes.byteLength > BACKUP_MAX_BYTES) {
    throw new AppError("PAYLOAD_TOO_LARGE", "Backup part exceeds maximum request size.", { max_bytes: BACKUP_MAX_BYTES });
  }

  const actualSha256 = sha256Bytes(rawBytes);
  const actualBytes = rawBytes.byteLength;
  let parsedRaw: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes);
    parsedRaw = JSON.parse(text);
  } catch {
    throw new ValidationError("Backup part is not valid UTF-8 JSON.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }

  const parsed = fileBackupPartSchema.safeParse(parsedRaw);
  if (!parsed.success) throw ValidationError.fromZod(parsed.error);
  const part = parsed.data;

  if (part.part_index !== partIndex) {
    throw new ValidationError(
      `Part index mismatch: route requested part ${partIndex}, payload declares part ${part.part_index}.`,
      undefined,
      "FILES_BACKUP_INTEGRITY_ERROR",
    );
  }
  if (
    part.counts.folders !== part.records.folders.length
    || part.counts.files !== part.records.files.length
    || part.counts.versions !== part.records.versions.length
    || part.counts.links !== part.records.links.length
  ) {
    throw new ValidationError("Backup part record counts do not match payload arrays.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }

  const computedRecordsSha256 = sha256Utf8(canonicalPartRecordsJson(part.records));
  if (computedRecordsSha256 !== part.records_sha256.toLowerCase()) {
    throw new ValidationError(
      "Backup part failed records_sha256 integrity verification.",
      { expected: part.records_sha256, actual: computedRecordsSha256 },
      "FILES_BACKUP_INTEGRITY_ERROR",
    );
  }

  const txOutcome = ctx.db.transaction((): { ok: true; data: UploadImportPartResult } | { ok: false; error: AppError } => {
    const session = ctx.db.one<ImportSessionRow>(`SELECT * FROM tal_file_import_sessions WHERE id = ?`, sessionId);
    if (!session) throw new NotFoundError("Restore session not found.");
    const ts = ctx.nowIso();

    if (session.status !== "staging") {
      throw new AppError("CONFLICT", `Restore session is ${session.status} and cannot accept parts.`);
    }
    if (session.expires_at <= ts) {
      ctx.db.run(`DELETE FROM tal_file_import_sessions WHERE id = ?`, sessionId);
      return {
        ok: false,
        error: new AppError("CONFLICT", "Restore session expired. Start a new restore session."),
      };
    }

    const index = JSON.parse(session.index_json) as FileBackupManifestIndex;
    const desc = index.parts.find((p) => p.part_index === partIndex);
    if (!desc) {
      throw new ValidationError(`Part ${partIndex} is not listed in this restore session.`, undefined, "FILES_BACKUP_INTEGRITY_ERROR");
    }
    if (part.snapshot_id !== session.snapshot_id) {
      throw new ValidationError("Backup part belongs to a different snapshot.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
    }
    if (part.part_id !== desc.part_id) {
      throw new ValidationError("Backup part_id does not match the backup index.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
    }
    if (part.metadata_only !== (session.metadata_only === 1)) {
      throw new ValidationError("Backup part metadata_only flag does not match the backup index.", undefined, "FILES_BACKUP_INTEGRITY_ERROR");
    }
    if (actualBytes !== desc.byte_length || actualSha256 !== desc.sha256.toLowerCase()) {
      throw new ValidationError(
        `Backup part ${partIndex} failed SHA-256 / byte-size verification against the backup index.`,
        { expected_bytes: desc.byte_length, actual_bytes: actualBytes, expected_sha256: desc.sha256, actual_sha256: actualSha256 },
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }
    if (computedRecordsSha256 !== desc.records_sha256.toLowerCase()) {
      throw new ValidationError(
        `Backup part ${partIndex} records_sha256 does not match the backup index.`,
        undefined,
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }
    if (
      part.counts.folders !== desc.counts.folders
      || part.counts.files !== desc.counts.files
      || part.counts.versions !== desc.counts.versions
      || part.counts.links !== desc.counts.links
    ) {
      throw new ValidationError(
        `Backup part ${partIndex} counts do not match the backup index.`,
        undefined,
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }

    const existingPart = ctx.db.one<{ sha256: string; records_sha256: string }>(
      `SELECT sha256, records_sha256 FROM tal_file_import_parts WHERE session_id = ? AND part_index = ?`,
      sessionId,
      partIndex,
    );
    if (existingPart) {
      if (existingPart.sha256 === actualSha256 && existingPart.records_sha256 === computedRecordsSha256) {
        const uploaded =
          ctx.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_import_parts WHERE session_id = ?`, sessionId)?.c ?? 0;
        return {
          ok: true,
          data: {
            part_index: partIndex,
            already_uploaded: true,
            uploaded_parts: uploaded,
            total_parts: session.total_parts,
          },
        };
      }
      throw new AppError(
        "CONFLICT",
        `Part ${partIndex} was already uploaded with different content.`,
        undefined,
        undefined,
        "FILES_BACKUP_INTEGRITY_ERROR",
      );
    }

    ctx.db.run(
      `INSERT INTO tal_file_import_parts (
        session_id, part_index, part_id, sha256, records_sha256, byte_length,
        folder_count, file_count, version_count, link_count, uploaded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      partIndex,
      part.part_id,
      actualSha256,
      computedRecordsSha256,
      actualBytes,
      part.counts.folders,
      part.counts.files,
      part.counts.versions,
      part.counts.links,
      ts,
    );

    // Stage all records into isolated session tables; PK & UNIQUE constraints catch within-part and cross-part duplicates atomically.
    try {
      for (const folder of part.records.folders) {
        ctx.db.run(
          `INSERT INTO tal_file_import_folders (session_id, id, part_index, parent_id, name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          folder.id,
          partIndex,
          folder.parent_id,
          folder.name,
          folder.created_at,
          folder.updated_at,
        );
      }
    } catch (error) {
      rethrowDuplicateConstraint(error, "folder ID");
    }

    try {
      for (const file of part.records.files) {
        ctx.db.run(
          `INSERT INTO tal_file_import_files (
            session_id, id, part_index, folder_id, name, description, favorite, current_version_id, state, created_at, updated_at, trashed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          file.id,
          partIndex,
          file.folder_id,
          file.name,
          file.description,
          file.favorite ? 1 : 0,
          file.current_version_id,
          file.state,
          file.created_at,
          file.updated_at,
          file.trashed_at,
        );
      }
    } catch (error) {
      rethrowDuplicateConstraint(error, "file ID");
    }

    try {
      for (const ver of part.records.versions) {
        ctx.db.run(
          `INSERT INTO tal_file_import_versions (
            session_id, id, part_index, file_id, version_number, size_bytes, declared_mime, detected_mime, sha256, state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          ver.id,
          partIndex,
          ver.file_id,
          ver.version_number,
          ver.size_bytes,
          ver.declared_mime,
          ver.detected_mime,
          ver.sha256,
          ver.state,
          ver.created_at,
        );
      }
    } catch (error) {
      rethrowDuplicateConstraint(error, "version ID or version number");
    }

    try {
      for (const link of part.records.links) {
        ctx.db.run(
          `INSERT INTO tal_file_import_links (
            session_id, id, part_index, entity_type, entity_id, file_id, version_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          link.id,
          partIndex,
          link.entity_type,
          link.entity_id,
          link.file_id,
          link.version_id,
          link.created_at,
        );
      }
    } catch (error) {
      rethrowDuplicateConstraint(error, "link ID");
    }

    const nextExpires = new Date(Date.parse(ts) + FILE_BACKUP_IMPORT_SESSION_TTL_MS).toISOString();
    ctx.db.run(
      `UPDATE tal_file_import_sessions SET expires_at = ?, updated_at = ? WHERE id = ?`,
      nextExpires,
      ts,
      sessionId,
    );
    const uploaded =
      ctx.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_import_parts WHERE session_id = ?`, sessionId)?.c ?? 0;

    return {
      ok: true,
      data: {
        part_index: partIndex,
        already_uploaded: false,
        uploaded_parts: uploaded,
        total_parts: session.total_parts,
      },
    };
  });
  if (!txOutcome.ok) throw txOutcome.error;
  return txOutcome.data;
}

function rethrowDuplicateConstraint(error: unknown, label: string): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    throw new ValidationError(`Backup manifest contains duplicate ${label} across parts.`, undefined, "FILES_BACKUP_INTEGRITY_ERROR");
  }
  throw error;
}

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

export function listImportPending(
  ctx: MultipartBackupContext,
  sessionId: string,
  opts: { cursor?: string; limit?: number } = {},
): FileBackupImportPendingPage {
  const session = ctx.db.one<{ id: string; status: string }>(
    `SELECT id, status FROM tal_file_import_sessions WHERE id = ?`,
    sessionId,
  );
  if (!session) throw new NotFoundError("Restore session not found.");
  const limit = Math.min(Math.max(1, opts.limit ?? 500), 1000);
  const cursor = opts.cursor ?? "";
  const rows = ctx.db.all<{ version_id: string; unverified: number; source_missing: number }>(
    `SELECT version_id, unverified, source_missing
     FROM tal_file_import_pending
     WHERE session_id = ? AND version_id > ?
     ORDER BY version_id ASC LIMIT ?`,
    sessionId,
    cursor,
    limit + 1,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const items: FileBackupImportPendingItem[] = page.map((r) => ({
    version_id: r.version_id,
    unverified: r.unverified === 1,
    source_missing: r.source_missing === 1,
  }));
  return {
    items,
    next_cursor: hasMore && page.length > 0 ? page[page.length - 1]!.version_id : null,
    has_more: hasMore,
  };
}

export function cancelImportSession(ctx: MultipartBackupContext, sessionId: string): boolean {
  return ctx.db.transaction(() => {
    const existing = ctx.db.one<{ id: string; status: string }>(
      `SELECT id, status FROM tal_file_import_sessions WHERE id = ?`,
      sessionId,
    );
    if (!existing) return false;
    if (existing.status === "committed") {
      throw new AppError("CONFLICT", "Cannot cancel an already committed restore session.");
    }
    ctx.db.run(`DELETE FROM tal_file_import_sessions WHERE id = ?`, sessionId);
    return true;
  });
}

export function expireStaleBackupSessionsInternal(ctx: MultipartBackupContext, atIso = ctx.nowIso()): number {
  let count = 0;
  const expiredExports = ctx.db.all<{ snapshot_id: string; pin_id: string | null }>(
    `SELECT snapshot_id, pin_id FROM tal_file_export_sessions WHERE status = 'active' AND expires_at <= ? LIMIT 50`,
    atIso,
  );
  for (const exp of expiredExports) {
    ctx.db.run(
      `UPDATE tal_file_export_sessions SET status = 'expired', updated_at = ? WHERE snapshot_id = ? AND status = 'active'`,
      atIso,
      exp.snapshot_id,
    );
    if (exp.pin_id) {
      ctx.db.run(`DELETE FROM tal_file_export_pins WHERE snapshot_id = ?`, exp.pin_id);
    }
    count++;
  }
  const expiredImports = ctx.db.run(
    `DELETE FROM tal_file_import_sessions WHERE status IN ('staging','committed') AND expires_at <= ?`,
    atIso,
  ).changes;
  count += expiredImports;
  return count;
}
