import { createHash } from "node:crypto";
import {
  BACKUP_MAX_BYTES,
  FILE_BACKUP_IMPORT_SESSION_TTL_MS,
  canonicalPartRecordsJson,
  fileBackupIndexSchema,
  fileBackupPartSchema,
  manifestDigestInput,
  validateFileBackupIndexStructure,
  type FileBackupImportPendingItem,
  type FileBackupImportPendingPage,
  type FileBackupImportSessionInfo,
  type FileBackupManifestIndex,
} from "@talorys/shared";
import { type Database, newId } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import type { FileBackupImportSummary } from "./backup";
import {
  type MultipartBackupContext,
  type ImportSessionRow,
  sha256Utf8,
  expireStaleBackupSessionsInternal,
} from "./backup-common";

export interface UploadImportPartResult {
  part_index: number;
  already_uploaded: boolean;
  uploaded_parts: number;
  total_parts: number;
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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
