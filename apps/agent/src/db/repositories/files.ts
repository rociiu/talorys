import {
  FILE_LIMITS,
  type FileCategory,
  type FileListPage,
  type FileProcessingStatus,
  type FileProcessingSummary,
  type FileRecord,
  type FileSortField,
  type FileState,
  type FileVersion,
  type FileVersionState,
} from "@talorys/shared";
import { type Database, ftsQuery, likePattern, now } from "../database";
import { AppError, NotFoundError, ValidationError } from "../../api/errors";
import { classifyFileFormat } from "../../files/security";
import { allocateFileRevision, normalizeNameKey } from "./folders";

// Pin expiry is already a dispatcher deadline. Exclude pinned files before
// limiting the batch so they cannot block other trash or cause empty wakes.
const UNPINNED_TRASH = `f.state = 'trashed' AND f.trashed_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM tal_file_versions v JOIN tal_file_export_pins p ON p.version_id = v.id
  WHERE v.file_id = f.id AND p.expires_at > ?
)`;

export interface FileRow {
  id: string;
  folder_id: string | null;
  name: string;
  name_key: string;
  description: string;
  favorite: number;
  current_version_id: string | null;
  state: FileState;
  revision: number;
  created_at: string;
  updated_at: string;
  trashed_at: string | null;
}

export interface FileVersionRow {
  id: string;
  file_id: string;
  version_number: number;
  object_key: string;
  size_bytes: number;
  declared_mime: string;
  detected_mime: string;
  etag: string | null;
  sha256: string | null;
  state: FileVersionState;
  created_at: string;
}

export interface FileDocumentRow {
  version_id: string;
  active_generation: number;
  pending_generation: number | null;
  last_generation: number;
  active_attempt_token: string | null;
  converter: string | null;
  status: FileProcessingStatus;
  source_digest: string | null;
  truncated: number;
  truncation_reason: string | null;
  diagnostic: string | null;
  indexed_bytes: number;
  chunk_count: number;
  processed_at: string | null;
  updated_at: string;
}

interface JoinedFileRow extends FileRow {
  v_size_bytes: number | null;
  v_declared_mime: string | null;
  v_detected_mime: string | null;
  v_state: FileVersionState | null;
  d_status: FileProcessingStatus | null;
  d_truncated: number | null;
  version_count: number;
}

interface CursorPayload {
  sort: FileSortField;
  order: "asc" | "desc";
  val: string | number;
  id: string;
}

function encodeCursor(c: CursorPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string, expectedSort: FileSortField, expectedOrder: "asc" | "desc"): CursorPayload {
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CursorPayload>;
    if (
      parsed.sort !== expectedSort
      || parsed.order !== expectedOrder
      || typeof parsed.id !== "string"
      || !parsed.id
      || (typeof parsed.val !== "string" && typeof parsed.val !== "number")
    ) {
      throw new Error("mismatch");
    }
    return parsed as CursorPayload;
  } catch {
    throw new ValidationError("Invalid pagination cursor.");
  }
}

export function presentDocument(row: FileDocumentRow): FileProcessingSummary {
  return {
    version_id: row.version_id,
    status: row.status,
    active_generation: row.active_generation,
    pending_generation: row.pending_generation,
    converter: row.converter,
    truncated: row.truncated === 1,
    truncation_reason: row.truncation_reason,
    diagnostic: row.diagnostic,
    indexed_bytes: row.indexed_bytes,
    chunk_count: row.chunk_count,
    processed_at: row.processed_at,
    updated_at: row.updated_at,
  };
}

export function presentVersion(
  row: FileVersionRow,
  currentVersionId: string | null,
  processing?: FileProcessingSummary | null,
  pinnedLinkCount?: number,
): FileVersion {
  return {
    id: row.id,
    file_id: row.file_id,
    version_number: row.version_number,
    size_bytes: row.size_bytes,
    declared_mime: row.declared_mime,
    detected_mime: row.detected_mime,
    etag: row.etag,
    sha256: row.sha256,
    state: row.state,
    created_at: row.created_at,
    is_current: row.id === currentVersionId,
    ...(pinnedLinkCount !== undefined ? { pinned_link_count: pinnedLinkCount } : {}),
    ...(processing !== undefined ? { processing } : {}),
  };
}

export interface ListFilesInput {
  folder_id?: string;
  q?: string;
  type?: "all" | "documents" | "images" | "other";
  category?: FileCategory;
  favorite?: boolean;
  state?: "active" | "trashed" | "missing" | "all";
  sort?: FileSortField;
  order?: "asc" | "desc";
  cursor?: string;
  limit?: number;
  include_content_matches?: boolean;
}

const DOC_MIMES_SQL = `('text/plain','text/markdown','text/x-markdown','text/csv','application/csv','application/json','text/tab-separated-values','application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')`;
const IMG_MIMES_SQL = `('image/jpeg','image/png','image/webp')`;

export class FileRepository {
  constructor(private readonly db: Database) {}

  getRow(id: string): FileRow | null {
    return this.db.one<FileRow>(`SELECT * FROM tal_files WHERE id = ?`, id);
  }

  requireRow(id: string): FileRow {
    const row = this.getRow(id);
    if (!row) throw new NotFoundError("File not found.");
    return row;
  }

  getVersionRow(versionId: string): FileVersionRow | null {
    return this.db.one<FileVersionRow>(`SELECT * FROM tal_file_versions WHERE id = ?`, versionId);
  }

  getVersionForFile(fileId: string, versionId: string): FileVersionRow | null {
    return this.db.one<FileVersionRow>(`SELECT * FROM tal_file_versions WHERE id = ? AND file_id = ?`, versionId, fileId);
  }

  listVersionRows(fileId: string, limit = 50): FileVersionRow[] {
    return this.db.all<FileVersionRow>(
      `SELECT * FROM tal_file_versions WHERE file_id = ? ORDER BY version_number DESC LIMIT ?`,
      fileId,
      Math.min(limit, FILE_LIMITS.maxPageLimit),
    );
  }

  nextVersionNumber(fileId: string): number {
    const row = this.db.one<{ m: number | null }>(`SELECT max(version_number) AS m FROM tal_file_versions WHERE file_id = ?`, fileId);
    return (row?.m ?? 0) + 1;
  }

  getDocument(versionId: string): FileDocumentRow | null {
    return this.db.one<FileDocumentRow>(`SELECT * FROM tal_file_documents WHERE version_id = ?`, versionId);
  }

  /** Batch link counts across all 4 typed junctions to avoid N+1 per-row subqueries. */
  batchLinkCounts(fileIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (fileIds.length === 0) return counts;
    const rows = this.db.all<{ file_id: string; n: number }>(
      `WITH ids AS (SELECT value FROM json_each(?))
       SELECT file_id, count(*) AS n FROM (
         SELECT file_id FROM tal_task_files WHERE file_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT file_id FROM tal_project_files WHERE file_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT file_id FROM tal_note_files WHERE file_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT file_id FROM tal_message_files WHERE file_id IN (SELECT value FROM ids) AND unavailable = 0
       ) GROUP BY file_id`,
      JSON.stringify(fileIds),
    );
    for (const row of rows) counts.set(row.file_id, row.n);
    return counts;
  }

  batchPinnedCountsByVersion(versionIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (versionIds.length === 0) return counts;
    const rows = this.db.all<{ version_id: string; n: number }>(
      `WITH ids AS (SELECT value FROM json_each(?))
       SELECT version_id, count(*) AS n FROM (
         SELECT version_id FROM tal_task_files WHERE version_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT version_id FROM tal_project_files WHERE version_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT version_id FROM tal_note_files WHERE version_id IN (SELECT value FROM ids)
         UNION ALL
         SELECT version_id FROM tal_message_files WHERE version_id IN (SELECT value FROM ids) AND unavailable = 0
       ) GROUP BY version_id`,
      JSON.stringify(versionIds),
    );
    for (const row of rows) counts.set(row.version_id, row.n);
    return counts;
  }

  private hydrateRows(rows: JoinedFileRow[], snippets?: Map<string, string>): FileRecord[] {
    const counts = this.batchLinkCounts(rows.map((r) => r.id));
    return rows.map((row) => {
      const detected = row.v_detected_mime ?? "application/octet-stream";
      const declared = row.v_declared_mime ?? detected;
      const policy = classifyFileFormat(detected, declared);
      const processingStatus: FileProcessingStatus =
        row.d_status ?? (policy.extractMode === "none" ? "unsupported" : "not_processed");
      return {
        id: row.id,
        folder_id: row.folder_id,
        name: row.name,
        description: row.description,
        favorite: row.favorite === 1,
        current_version_id: row.current_version_id,
        state: row.state,
        revision: row.revision,
        created_at: row.created_at,
        updated_at: row.updated_at,
        trashed_at: row.trashed_at,
        size_bytes: row.v_size_bytes ?? 0,
        mime_type: declared,
        detected_mime: detected,
        version_count: row.version_count,
        preview_kind: policy.previewKind,
        extract_mode: policy.extractMode,
        processing_status: processingStatus,
        processing_truncated: row.d_truncated === 1,
        link_count: counts.get(row.id) ?? 0,
        ...(snippets?.has(row.id) ? { content_snippet: snippets.get(row.id) } : {}),
      };
    });
  }

  getHydrated(id: string): FileRecord | null {
    const row = this.db.one<JoinedFileRow>(
      `SELECT f.*,
         v.size_bytes AS v_size_bytes,
         v.declared_mime AS v_declared_mime,
         v.detected_mime AS v_detected_mime,
         v.state AS v_state,
         d.status AS d_status,
         d.truncated AS d_truncated,
         (SELECT count(*) FROM tal_file_versions vc WHERE vc.file_id = f.id) AS version_count
       FROM tal_files f
       LEFT JOIN tal_file_versions v ON v.id = f.current_version_id
       LEFT JOIN tal_file_documents d ON d.version_id = f.current_version_id
       WHERE f.id = ?`,
      id,
    );
    return row ? this.hydrateRows([row])[0]! : null;
  }

  list(input: ListFilesInput = {}): FileListPage {
    const limit = Math.min(Math.max(1, input.limit ?? FILE_LIMITS.defaultPageLimit), FILE_LIMITS.maxPageLimit);
    const sort: FileSortField = input.sort ?? "updated_at";
    const order: "asc" | "desc" = input.order ?? (sort === "name" ? "asc" : "desc");
    const category: FileCategory = input.category ?? "all";
    const where: string[] = [];
    const params: unknown[] = [];

    // State filter
    if (category === "trash" || input.state === "trashed") {
      where.push(`f.state = 'trashed'`);
    } else if (input.state === "missing") {
      where.push(`f.state = 'missing'`);
    } else if (input.state === "all") {
      where.push(`f.state IN ('active','trashed','missing')`);
    } else {
      where.push(`f.state IN ('active','missing')`);
    }

    // Folder filter (when browsing folder tree; root uses folder_id="root" or empty)
    if (input.folder_id !== undefined && category !== "trash" && category !== "recent" && category !== "favorites" && !input.q?.trim()) {
      if (input.folder_id === "" || input.folder_id === "root") {
        where.push(`f.folder_id IS NULL`);
      } else {
        where.push(`f.folder_id = ?`);
        params.push(input.folder_id);
      }
    }

    if (category === "favorites" || input.favorite === true) {
      where.push(`f.favorite = 1`);
    } else if (input.favorite === false) {
      where.push(`f.favorite = 0`);
    }

    const effectiveType =
      input.type && input.type !== "all"
        ? input.type
        : category === "documents" || category === "images" || category === "other"
          ? category
          : "all";

    if (effectiveType === "documents") {
      where.push(`coalesce(v.detected_mime, 'application/octet-stream') IN ${DOC_MIMES_SQL}`);
    } else if (effectiveType === "images") {
      where.push(`coalesce(v.detected_mime, 'application/octet-stream') IN ${IMG_MIMES_SQL}`);
    } else if (effectiveType === "other") {
      where.push(`coalesce(v.detected_mime, 'application/octet-stream') NOT IN ${DOC_MIMES_SQL} AND coalesce(v.detected_mime, 'application/octet-stream') NOT IN ${IMG_MIMES_SQL}`);
    }

    // Query search (filename/description always; indexed content only if explicitly requested for eligible ready active versions).
    const snippets = new Map<string, string>();
    const qTrim = input.q?.trim() ?? "";
    if (qTrim) {
      const pattern = likePattern(qTrim);
      if (input.include_content_matches && category !== "trash") {
        const match = ftsQuery(qTrim, 6);
        if (match) {
          const contentHits = this.db.all<{ file_id: string; text: string }>(
            `SELECT DISTINCT f.id AS file_id, c.text AS text
             FROM tal_file_chunks_fts fts
             JOIN tal_file_chunks c ON c.rowid = fts.rowid
             JOIN tal_file_documents d ON d.version_id = c.version_id AND d.active_generation = c.generation AND d.active_generation > 0 AND d.status != 'cancelled'
             JOIN tal_files f ON f.current_version_id = c.version_id AND f.state = 'active'
             WHERE tal_file_chunks_fts MATCH ? AND c.published = 1
             ORDER BY bm25(tal_file_chunks_fts)
             LIMIT 100`,
            match,
          );
          for (const hit of contentHits) {
            if (!snippets.has(hit.file_id)) snippets.set(hit.file_id, hit.text.slice(0, 180));
          }
        }
      }
      if (snippets.size > 0) {
        const ids = [...snippets.keys()];
        where.push(`(f.name LIKE ? ESCAPE '\\' OR f.description LIKE ? ESCAPE '\\' OR f.id IN (SELECT value FROM json_each(?)))`);
        params.push(pattern, pattern, JSON.stringify(ids));
      } else {
        where.push(`(f.name LIKE ? ESCAPE '\\' OR f.description LIKE ? ESCAPE '\\')`);
        params.push(pattern, pattern);
      }
    }

    // Stable sort column & cursor pagination.
    const sortExpr =
      sort === "name"
        ? "f.name_key"
        : sort === "created_at"
          ? "f.created_at"
          : sort === "size_bytes"
            ? "coalesce(v.size_bytes, 0)"
            : "f.updated_at";
    const dir = order === "asc" ? "ASC" : "DESC";
    const cmp = order === "asc" ? ">" : "<";

    if (input.cursor) {
      const cur = decodeCursor(input.cursor, sort, order);
      where.push(`(${sortExpr} ${cmp} ? OR (${sortExpr} = ? AND f.id ${cmp} ?))`);
      params.push(cur.val, cur.val, cur.id);
    }

    const rows = this.db.all<JoinedFileRow>(
      `SELECT f.*,
         v.size_bytes AS v_size_bytes,
         v.declared_mime AS v_declared_mime,
         v.detected_mime AS v_detected_mime,
         v.state AS v_state,
         d.status AS d_status,
         d.truncated AS d_truncated,
         (SELECT count(*) FROM tal_file_versions vc WHERE vc.file_id = f.id) AS version_count
       FROM tal_files f
       LEFT JOIN tal_file_versions v ON v.id = f.current_version_id
       LEFT JOIN tal_file_documents d ON d.version_id = f.current_version_id
       WHERE ${where.join(" AND ")}
       ORDER BY ${sortExpr} ${dir}, f.id ${dir}
       LIMIT ?`,
      ...params,
      limit + 1,
    );

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const files = this.hydrateRows(pageRows, snippets);
    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      const val =
        sort === "name"
          ? last.name_key
          : sort === "created_at"
            ? last.created_at
            : sort === "size_bytes"
              ? (last.v_size_bytes ?? 0)
              : last.updated_at;
      nextCursor = encodeCursor({ sort, order, val, id: last.id });
    }
    return { files, next_cursor: nextCursor, has_more: hasMore };
  }

  updateMetadata(
    id: string,
    patch: { name?: string; folder_id?: string | null; description?: string; favorite?: boolean; expected_revision: number },
  ): FileRow {
    return this.db.transaction(() => {
      const existing = this.requireRow(id);
      if (existing.state === "purging") {
        throw new AppError("CONFLICT", "This file is being permanently deleted.", undefined, undefined, "FILES_REVISION_CONFLICT");
      }
      if (existing.revision !== patch.expected_revision) {
        throw new AppError("CONFLICT", "This file changed elsewhere.", { file: this.getHydrated(id) }, undefined, "FILES_REVISION_CONFLICT");
      }
      if (patch.folder_id) {
        const folder = this.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, patch.folder_id);
        if (!folder) throw new ValidationError("Destination folder does not exist.");
      }
      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      const nextFolder = patch.folder_id !== undefined ? patch.folder_id : existing.folder_id;
      const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
      const nextFav = patch.favorite !== undefined ? (patch.favorite ? 1 : 0) : existing.favorite;
      const revision = allocateFileRevision(this.db);
      const ts = now();
      this.db.run(
        `UPDATE tal_files
         SET folder_id = ?, name = ?, name_key = ?, description = ?, favorite = ?, revision = ?, updated_at = ?
         WHERE id = ?`,
        nextFolder,
        nextName,
        normalizeNameKey(nextName),
        nextDesc,
        nextFav,
        revision,
        ts,
        id,
      );
      return this.requireRow(id);
    });
  }

  trash(id: string, expectedRevision: number): FileRow {
    return this.db.transaction(() => {
      const existing = this.requireRow(id);
      if (existing.revision !== expectedRevision) {
        throw new AppError("CONFLICT", "This file changed elsewhere.", { file: this.getHydrated(id) }, undefined, "FILES_REVISION_CONFLICT");
      }
      if (existing.state === "trashed") return existing;
      if (existing.state === "purging") {
        throw new AppError("CONFLICT", "This file is already being permanently deleted.", undefined, undefined, "FILES_REVISION_CONFLICT");
      }
      const revision = allocateFileRevision(this.db);
      const ts = now();
      this.db.run(
        `UPDATE tal_files SET state = 'trashed', trashed_at = ?, revision = ?, updated_at = ? WHERE id = ?`,
        ts,
        revision,
        ts,
        id,
      );
      return this.requireRow(id);
    });
  }

  restore(id: string, expectedRevision: number, folderId?: string | null): FileRow {
    return this.db.transaction(() => {
      const existing = this.requireRow(id);
      if (existing.revision !== expectedRevision) {
        throw new AppError("CONFLICT", "This file changed elsewhere.", { file: this.getHydrated(id) }, undefined, "FILES_REVISION_CONFLICT");
      }
      if (existing.state !== "trashed") {
        throw new AppError("CONFLICT", "Only trashed files can be restored.", undefined, undefined, "FILES_REVISION_CONFLICT");
      }
      let nextFolder = folderId !== undefined ? folderId : existing.folder_id;
      if (nextFolder && !this.db.one(`SELECT 1 FROM tal_folders WHERE id = ?`, nextFolder)) {
        // If the original folder was deleted while the file was in Trash, restore to root cleanly.
        nextFolder = null;
      }
      const currentVer = existing.current_version_id ? this.getVersionRow(existing.current_version_id) : null;
      const nextState: FileState = currentVer && currentVer.state === "ready" ? "active" : "missing";
      const revision = allocateFileRevision(this.db);
      const ts = now();
      this.db.run(
        `UPDATE tal_files SET state = ?, folder_id = ?, trashed_at = NULL, revision = ?, updated_at = ? WHERE id = ?`,
        nextState,
        nextFolder,
        revision,
        ts,
        id,
      );
      return this.requireRow(id);
    });
  }

  oldestUnpinnedTrash(atIso: string): string | null {
    return this.db.one<{ oldest: string | null }>(
      `SELECT min(f.trashed_at) AS oldest FROM tal_files f WHERE ${UNPINNED_TRASH}`,
      atIso,
    )?.oldest ?? null;
  }

  expiredTrashIds(cutoffIso: string, atIso: string, limit = 25): string[] {
    return this.db
      .all<{ id: string }>(
        `SELECT f.id FROM tal_files f WHERE ${UNPINNED_TRASH} AND f.trashed_at <= ? ORDER BY f.trashed_at ASC LIMIT ?`,
        atIso,
        cutoffIso,
        limit,
      )
      .map((r) => r.id);
  }
}
