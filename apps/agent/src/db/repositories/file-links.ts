import {
  FILE_LIMITS,
  type DocumentCitation,
  type EntityFileLink,
  type FileEntityType,
  type FileProcessingStatus,
  type MessageFileAttachment,
  type ReverseFileLink,
  type ReverseFileLinksPage,
} from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { AppError, NotFoundError, ValidationError } from "../../api/errors";
import { classifyFileFormat } from "../../files/security";

type MutableEntityType = Exclude<FileEntityType, "message">;

interface TableSpec {
  table: string;
  parentCol: string;
  parentTable: string;
}

const MUTABLE_TABLES: Record<MutableEntityType, TableSpec> = {
  task: { table: "tal_task_files", parentCol: "task_id", parentTable: "tal_tasks" },
  project: { table: "tal_project_files", parentCol: "project_id", parentTable: "tal_projects" },
  note: { table: "tal_note_files", parentCol: "note_id", parentTable: "tal_notes" },
};

interface EntityLinkRow {
  link_id: string;
  entity_id: string;
  file_id: string | null;
  version_id: string | null;
  created_at: string;
  f_name: string | null;
  f_state: "active" | "trashed" | "purging" | "missing" | null;
  f_current_version_id: string | null;
  v_size_bytes: number | null;
  v_declared_mime: string | null;
  v_detected_mime: string | null;
  v_state: "ready" | "missing" | "purging" | null;
  d_status: FileProcessingStatus | null;
}

function presentEntityLink(entityType: FileEntityType, row: EntityLinkRow): EntityFileLink {
  const pinned = entityType === "message" || row.version_id !== null;
  let unavailableReason: EntityFileLink["unavailable_reason"] = null;
  if (!row.file_id || !row.f_state || row.f_state === "purging") {
    unavailableReason = "purged";
  } else if (row.f_state === "trashed") {
    unavailableReason = "trashed";
  } else if (row.f_state === "missing" || !row.v_state || row.v_state !== "ready") {
    unavailableReason = "missing";
  }
  const unavailable = unavailableReason !== null;
  const detected = row.v_detected_mime ?? "application/octet-stream";
  const declared = row.v_declared_mime ?? detected;
  const policy = classifyFileFormat(detected, declared);
  const resolvedVersionId = row.version_id ?? row.f_current_version_id;
  const isOutdated = !unavailable && pinned && row.version_id !== null && row.f_current_version_id !== null && row.version_id !== row.f_current_version_id;
  return {
    link_id: row.link_id,
    entity_type: entityType,
    entity_id: row.entity_id,
    file_id: unavailableReason === "purged" ? null : row.file_id,
    version_id: unavailableReason === "purged" ? null : resolvedVersionId,
    pinned,
    unavailable,
    unavailable_reason: unavailableReason,
    file_name: unavailableReason === "purged" ? null : row.f_name,
    size_bytes: unavailableReason === "purged" ? null : row.v_size_bytes,
    mime_type: unavailableReason === "purged" ? null : declared,
    preview_kind: unavailable ? "none" : policy.previewKind,
    processing_status: unavailable ? null : (row.d_status ?? (policy.extractMode === "none" ? "unsupported" : "not_processed")),
    is_outdated: isOutdated,
    created_at: row.created_at,
  };
}

export class FileLinkRepository {
  constructor(private readonly db: Database) {}

  private assertParentExists(entityType: MutableEntityType, entityId: string): void {
    const { parentTable } = MUTABLE_TABLES[entityType];
    if (!this.db.one(`SELECT 1 AS x FROM ${parentTable} WHERE id = ?`, entityId)) {
      throw new NotFoundError(`${entityType[0]!.toUpperCase()}${entityType.slice(1)} not found.`);
    }
  }

  /** Validates that `fileId` is active and (when provided) `versionId` belongs to `fileId` and is ready. */
  validateAttachable(fileId: string, versionId?: string | null): { fileId: string; versionId: string | null; resolvedVersionId: string } {
    const file = this.db.one<{ id: string; state: string; current_version_id: string | null }>(
      `SELECT id, state, current_version_id FROM tal_files WHERE id = ?`,
      fileId,
    );
    if (!file) throw new NotFoundError("File not found.");
    if (file.state !== "active" || !file.current_version_id) {
      throw new AppError("CONFLICT", "This file is not available to attach.", { file_id: fileId }, undefined, "FILES_SOURCE_UNAVAILABLE");
    }
    const checkVersionId = versionId ?? file.current_version_id;
    const version = this.db.one<{ id: string; file_id: string; state: string }>(
      `SELECT id, file_id, state FROM tal_file_versions WHERE id = ?`,
      checkVersionId,
    );
    if (!version || version.file_id !== fileId) {
      throw new ValidationError("The selected version does not belong to this file.", { file_id: fileId, version_id: checkVersionId }, "FILES_VERSION_MISMATCH");
    }
    if (version.state !== "ready") {
      throw new AppError("CONFLICT", "The selected file version is unavailable.", { file_id: fileId, version_id: checkVersionId }, undefined, "FILES_SOURCE_UNAVAILABLE");
    }
    return { fileId, versionId: versionId ?? null, resolvedVersionId: version.id };
  }

  listForEntity(entityType: MutableEntityType, entityId: string): EntityFileLink[] {
    this.assertParentExists(entityType, entityId);
    const { table, parentCol } = MUTABLE_TABLES[entityType];
    const rows = this.db.all<EntityLinkRow>(
      `SELECT l.id AS link_id, l.${parentCol} AS entity_id, l.file_id, l.version_id, l.created_at,
         f.name AS f_name, f.state AS f_state, f.current_version_id AS f_current_version_id,
         v.size_bytes AS v_size_bytes, v.declared_mime AS v_declared_mime, v.detected_mime AS v_detected_mime, v.state AS v_state,
         d.status AS d_status
       FROM ${table} l
       LEFT JOIN tal_files f ON f.id = l.file_id
       LEFT JOIN tal_file_versions v ON v.id = coalesce(l.version_id, f.current_version_id)
       LEFT JOIN tal_file_documents d ON d.version_id = v.id
       WHERE l.${parentCol} = ?
       ORDER BY l.created_at DESC, l.id DESC`,
      entityId,
    );
    return rows.map((row) => presentEntityLink(entityType, row));
  }

  countForEntity(entityType: MutableEntityType, entityId: string): number {
    const { table, parentCol } = MUTABLE_TABLES[entityType];
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM ${table} l JOIN tal_files f ON f.id = l.file_id WHERE l.${parentCol} = ? AND f.state = 'active'`,
        entityId,
      )?.n ?? 0
    );
  }

  attach(entityType: MutableEntityType, entityId: string, fileId: string, versionId?: string | null, opts: { inTransaction?: boolean } = {}): EntityFileLink {
    const run = (): EntityFileLink => {
      this.assertParentExists(entityType, entityId);
      const checked = this.validateAttachable(fileId, versionId);
      const { table, parentCol } = MUTABLE_TABLES[entityType];
      const existing = this.db.one<{ id: string }>(
        `SELECT id FROM ${table} WHERE ${parentCol} = ? AND file_id = ?`,
        entityId,
        checked.fileId,
      );
      if (existing) {
        if (checked.versionId !== null) {
          this.db.run(`UPDATE ${table} SET version_id = ? WHERE id = ?`, checked.versionId, existing.id);
        }
        return this.listForEntity(entityType, entityId).find((l) => l.link_id === existing.id)!;
      }
      const id = newId();
      this.db.run(
        `INSERT INTO ${table} (id, ${parentCol}, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
        id,
        entityId,
        checked.fileId,
        checked.versionId,
        now(),
      );
      return this.listForEntity(entityType, entityId).find((l) => l.link_id === id)!;
    };
    return opts.inTransaction ? run() : this.db.transaction(run);
  }

  unlink(entityType: MutableEntityType, entityId: string, linkId: string): void {
    this.assertParentExists(entityType, entityId);
    const { table, parentCol } = MUTABLE_TABLES[entityType];
    const { changes } = this.db.run(`DELETE FROM ${table} WHERE id = ? AND ${parentCol} = ?`, linkId, entityId);
    if (changes === 0) throw new NotFoundError("Attachment link not found.");
  }

  /** Attaches immutable pinned file versions to a newly accepted chat message (called inside turn acceptance transaction). */
  attachToMessage(messageId: string, attachments: readonly { file_id: string; version_id: string }[]): void {
    if (attachments.length === 0) return;
    const ts = now();
    for (const att of attachments) {
      this.validateAttachable(att.file_id, att.version_id);
      this.db.run(
        `INSERT INTO tal_message_files (id, message_id, file_id, version_id, unavailable, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
        newId(),
        messageId,
        att.file_id,
        att.version_id,
        ts,
      );
    }
  }

  /** Returns the originally persisted attachment set for a message (used both for UI hydration and retry fencing). */
  listForMessages(messageIds: readonly string[]): Map<string, MessageFileAttachment[]> {
    const out = new Map<string, MessageFileAttachment[]>();
    if (messageIds.length === 0) return out;
    interface MsgRow {
      link_id: string;
      message_id: string;
      file_id: string | null;
      version_id: string | null;
      unavailable: number;
      f_name: string | null;
      f_state: "active" | "trashed" | "purging" | "missing" | null;
      v_size_bytes: number | null;
      v_declared_mime: string | null;
      v_detected_mime: string | null;
      v_state: "ready" | "missing" | "purging" | null;
      d_status: FileProcessingStatus | null;
    }
    const rows = this.db.all<MsgRow>(
      `SELECT l.id AS link_id, l.message_id, l.file_id, l.version_id, l.unavailable,
         f.name AS f_name, f.state AS f_state,
         v.size_bytes AS v_size_bytes, v.declared_mime AS v_declared_mime, v.detected_mime AS v_detected_mime, v.state AS v_state,
         d.status AS d_status
       FROM tal_message_files l
       LEFT JOIN tal_files f ON f.id = l.file_id
       LEFT JOIN tal_file_versions v ON v.id = l.version_id
       LEFT JOIN tal_file_documents d ON d.version_id = l.version_id
       WHERE l.message_id IN (SELECT value FROM json_each(?))
       ORDER BY l.created_at ASC, l.id ASC`,
      JSON.stringify(messageIds),
    );
    for (const row of rows) {
      let unavailableReason: MessageFileAttachment["unavailable_reason"] = null;
      if (row.unavailable === 1 || !row.file_id || !row.version_id || !row.f_state || row.f_state === "purging") {
        unavailableReason = "purged";
      } else if (row.f_state === "trashed") {
        unavailableReason = "trashed";
      } else if (row.f_state === "missing" || !row.v_state || row.v_state !== "ready") {
        unavailableReason = "missing";
      }
      const isPurged = unavailableReason === "purged";
      const detected = row.v_detected_mime ?? "application/octet-stream";
      const declared = row.v_declared_mime ?? detected;
      const policy = classifyFileFormat(detected, declared);
      const item: MessageFileAttachment = {
        link_id: row.link_id,
        file_id: isPurged ? null : row.file_id,
        version_id: isPurged ? null : row.version_id,
        name: isPurged ? null : row.f_name,
        size_bytes: isPurged ? null : row.v_size_bytes,
        mime_type: isPurged ? null : declared,
        unavailable: unavailableReason !== null,
        unavailable_reason: unavailableReason,
        processing_status: unavailableReason !== null ? null : (row.d_status ?? (policy.extractMode === "none" ? "unsupported" : "not_processed")),
      };
      const arr = out.get(row.message_id) ?? [];
      arr.push(item);
      out.set(row.message_id, arr);
    }
    return out;
  }

  saveCitations(
    messageId: string,
    citations: readonly {
      citation_key: string;
      file_id: string;
      version_id: string;
      chunk_id: string | null;
      heading: string | null;
      page_locator: string | null;
      chunk_locator?: string | null;
      generation: number;
    }[],
  ): void {
    if (citations.length === 0) return;
    const ts = now();
    for (const c of citations) {
      this.db.run(
        `INSERT INTO tal_message_citations (
          id, message_id, citation_key, file_id, version_id, chunk_id, heading, page_locator, chunk_locator, generation, unavailable, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        newId(),
        messageId,
        c.citation_key,
        c.file_id,
        c.version_id,
        c.chunk_id,
        c.heading,
        c.page_locator,
        c.chunk_locator ?? null,
        c.generation,
        ts,
      );
    }
  }

  listCitationsForMessages(messageIds: readonly string[]): Map<string, DocumentCitation[]> {
    const out = new Map<string, DocumentCitation[]>();
    if (messageIds.length === 0) return out;
    interface CitRow {
      message_id: string;
      citation_key: string;
      file_id: string | null;
      version_id: string | null;
      chunk_id: string | null;
      heading: string | null;
      page_locator: string | null;
      chunk_locator: string | null;
      unavailable: number;
      f_name: string | null;
      f_state: string | null;
      v_state: string | null;
    }
    const rows = this.db.all<CitRow>(
      `SELECT c.message_id, c.citation_key, c.file_id, c.version_id, c.chunk_id, c.heading, c.page_locator, c.chunk_locator, c.unavailable,
         f.name AS f_name, f.state AS f_state, v.state AS v_state
       FROM tal_message_citations c
       LEFT JOIN tal_files f ON f.id = c.file_id
       LEFT JOIN tal_file_versions v ON v.id = c.version_id
       WHERE c.message_id IN (SELECT value FROM json_each(?))
       ORDER BY c.created_at ASC, c.citation_key ASC`,
      JSON.stringify(messageIds),
    );
    for (const row of rows) {
      const unavailable = row.unavailable === 1 || !row.file_id || !row.f_state || row.f_state !== "active" || row.v_state !== "ready";
      const purged = row.unavailable === 1 || !row.file_id || !row.f_state || row.f_state === "purging";
      const item: DocumentCitation = {
        citation_key: row.citation_key,
        file_id: purged ? null : row.file_id,
        version_id: purged ? null : row.version_id,
        file_name: purged ? null : row.f_name,
        chunk_id: purged ? null : row.chunk_id,
        heading: purged ? null : row.heading,
        page_locator: purged ? null : row.page_locator,
        ...(purged || !row.chunk_locator ? {} : { chunk_locator: row.chunk_locator }),
        unavailable,
      };
      const arr = out.get(row.message_id) ?? [];
      arr.push(item);
      out.set(row.message_id, arr);
    }
    return out;
  }

  /** Summary counts for FileDetail and purge impact confirmation. */
  linkSummary(fileId: string): { total: number; tasks: number; projects: number; notes: number; messages: number } {
    const tasks = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_task_files WHERE file_id = ?`, fileId)?.n ?? 0;
    const projects = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_project_files WHERE file_id = ?`, fileId)?.n ?? 0;
    const notes = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_note_files WHERE file_id = ?`, fileId)?.n ?? 0;
    const messages = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_message_files WHERE file_id = ? AND unavailable = 0`, fileId)?.n ?? 0;
    return { total: tasks + projects + notes + messages, tasks, projects, notes, messages };
  }

  /** Paginated reverse-link lookup resolving titles and UI routes server-side. */
  reverseLinks(fileId: string, opts: { limit?: number; offset?: number } = {}): ReverseFileLinksPage {
    const limit = Math.min(Math.max(1, opts.limit ?? FILE_LIMITS.defaultPageLimit), FILE_LIMITS.maxPageLimit);
    const offset = Math.max(0, opts.offset ?? 0);
    const summary = this.linkSummary(fileId);

    interface UnionRow {
      link_id: string;
      entity_type: FileEntityType;
      entity_id: string;
      title: string;
      extra_id: string | null;
      version_id: string | null;
      created_at: string;
    }

    const rows = this.db.all<UnionRow>(
      `SELECT * FROM (
         SELECT l.id AS link_id, 'task' AS entity_type, t.id AS entity_id, t.title AS title, NULL AS extra_id, l.version_id, l.created_at
         FROM tal_task_files l JOIN tal_tasks t ON t.id = l.task_id WHERE l.file_id = ?
         UNION ALL
         SELECT l.id AS link_id, 'project' AS entity_type, p.id AS entity_id, p.name AS title, NULL AS extra_id, l.version_id, l.created_at
         FROM tal_project_files l JOIN tal_projects p ON p.id = l.project_id WHERE l.file_id = ?
         UNION ALL
         SELECT l.id AS link_id, 'note' AS entity_type, n.id AS entity_id, n.title AS title, NULL AS extra_id, l.version_id, l.created_at
         FROM tal_note_files l JOIN tal_notes n ON n.id = l.note_id WHERE l.file_id = ?
         UNION ALL
         SELECT l.id AS link_id, 'message' AS entity_type, m.id AS entity_id, c.title AS title, c.id AS extra_id, l.version_id, l.created_at
         FROM tal_message_files l
         JOIN tal_messages m ON m.id = l.message_id
         JOIN tal_conversations c ON c.id = m.conversation_id
         WHERE l.file_id = ? AND l.unavailable = 0
       )
       ORDER BY created_at DESC, link_id DESC
       LIMIT ? OFFSET ?`,
      fileId,
      fileId,
      fileId,
      fileId,
      limit + 1,
      offset,
    );

    const hasMore = rows.length > limit;
    const links: ReverseFileLink[] = rows.slice(0, limit).map((row) => ({
      link_id: row.link_id,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      title: row.title,
      path:
        row.entity_type === "task"
          ? `/tasks?task=${encodeURIComponent(row.entity_id)}`
          : row.entity_type === "project"
            ? `/projects/${encodeURIComponent(row.entity_id)}`
            : row.entity_type === "note"
              ? `/notes/${encodeURIComponent(row.entity_id)}`
              : `/chat/${encodeURIComponent(row.extra_id ?? "")}`,
      version_id: row.version_id,
      pinned: row.entity_type === "message" || row.version_id !== null,
      created_at: row.created_at,
    }));

    return { links, total: summary.total, has_more: hasMore };
  }

  /**
   * Removes mutable entity links and anonymizes historical chat references & citations on purge.
   * Never preserves purged filenames, headings, or snippets.
   */
  unlinkForPurge(fileId: string): void {
    this.db.run(`DELETE FROM tal_task_files WHERE file_id = ?`, fileId);
    this.db.run(`DELETE FROM tal_project_files WHERE file_id = ?`, fileId);
    this.db.run(`DELETE FROM tal_note_files WHERE file_id = ?`, fileId);
    this.db.run(
      `UPDATE tal_message_files SET file_id = NULL, version_id = NULL, unavailable = 1 WHERE file_id = ?`,
      fileId,
    );
    this.db.run(
      `UPDATE tal_message_citations
       SET file_id = NULL, version_id = NULL, chunk_id = NULL, heading = NULL, page_locator = NULL, chunk_locator = NULL, unavailable = 1
       WHERE file_id = ?`,
      fileId,
    );
  }

  /** True if any active entity or message pins `versionId` (prevents auto-eviction of pinned old versions). */
  isVersionPinned(versionId: string): boolean {
    return !!(
      this.db.one(`SELECT 1 AS x FROM tal_message_files WHERE version_id = ? AND unavailable = 0 LIMIT 1`, versionId)
      || this.db.one(`SELECT 1 AS x FROM tal_task_files WHERE version_id = ? LIMIT 1`, versionId)
      || this.db.one(`SELECT 1 AS x FROM tal_project_files WHERE version_id = ? LIMIT 1`, versionId)
      || this.db.one(`SELECT 1 AS x FROM tal_note_files WHERE version_id = ? LIMIT 1`, versionId)
    );
  }

  /** Returns active versions linked to a project (for explicit project-scoped document Q&A). */
  activeProjectFileVersions(projectId: string, limit = FILE_LIMITS.maxProjectScopedFiles): { file_id: string; version_id: string; name: string }[] {
    return this.db.all<{ file_id: string; version_id: string; name: string }>(
      `SELECT f.id AS file_id, coalesce(l.version_id, f.current_version_id) AS version_id, f.name
       FROM tal_project_files l
       JOIN tal_files f ON f.id = l.file_id
       JOIN tal_file_versions v ON v.id = coalesce(l.version_id, f.current_version_id)
       WHERE l.project_id = ? AND f.state = 'active' AND v.state = 'ready'
       ORDER BY l.created_at DESC
       LIMIT ?`,
      projectId,
      limit,
    );
  }

  /** Total count of active ready files linked to a project (used to disclose bounded subset scope). */
  countActiveProjectFileVersions(projectId: string): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n
         FROM tal_project_files l
         JOIN tal_files f ON f.id = l.file_id
         JOIN tal_file_versions v ON v.id = coalesce(l.version_id, f.current_version_id)
         WHERE l.project_id = ? AND f.state = 'active' AND v.state = 'ready'`,
        projectId,
      )?.n ?? 0
    );
  }
}
