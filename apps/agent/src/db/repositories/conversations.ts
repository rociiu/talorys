import { type ChatMessage, type Conversation, type ToolActivity, toolActivitySchema } from "@talorys/shared";
import { type Database, likePattern, newId, now } from "../database";
import { NotFoundError } from "../../api/errors";

interface MessageRow {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  tools: string;
  status: ChatMessage["status"];
  error: string | null;
  created_at: string;
  source: "chat" | "import";
}

export interface ConversationRecord extends Conversation {
  summary: string | null;
  summary_upto: string | null;
  summary_upto_id: string | null;
  summary_upto_offset: number | null;
  doc_protected: boolean;
  doc_protected_at?: string | null;
  doc_protected_reason?: string | null;
}

interface ConversationRow {
  id: string;
  title: string;
  summary: string | null;
  summary_upto: string | null;
  summary_upto_id: string | null;
  summary_upto_offset: number | null;
  doc_protected: number;
  doc_protected_at: string | null;
  doc_protected_reason: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

function toConversationRecord(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    title: row.title,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.message_count !== undefined ? { message_count: row.message_count } : {}),
    doc_protected: row.doc_protected === 1,
    summary: row.summary,
    summary_upto: row.summary_upto,
    summary_upto_id: row.summary_upto_id,
    summary_upto_offset: row.summary_upto_offset,
    doc_protected_at: row.doc_protected_at,
    doc_protected_reason: row.doc_protected_reason,
  };
}

export interface SummaryCursorQuery {
  createdAt: string | null;
  messageId: string | null;
  offset: number | null;
}

export interface UnsummarizedBacklog {
  messages: ChatMessage[];
  /** Character offset within `messages[0].content` already summarized, or 0. */
  startOffset: number;
  /** True when more unsummarized messages exist beyond this bounded batch. */
  hasMore: boolean;
}

/** Decodes stored tool activity, dropping malformed entries (e.g. from an imported backup). */
export function decodeTools(raw: unknown): ToolActivity[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = toolActivitySchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function toMessage(row: MessageRow): ChatMessage {
  return { ...row, tools: decodeTools(row.tools) };
}

export class ConversationRepository {
  constructor(private readonly db: Database) {}

  list(opts: { q?: string; limit?: number } = {}): Conversation[] {
    interface ListRow {
      id: string;
      title: string;
      created_at: string;
      updated_at: string;
      doc_protected: number;
      message_count: number;
    }
    const rows = opts.q
      ? (() => {
          const pattern = likePattern(opts.q);
          return this.db.all<ListRow>(
            `SELECT c.id, c.title, c.created_at, c.updated_at, c.doc_protected,
               (SELECT count(*) FROM tal_messages m WHERE m.conversation_id = c.id) AS message_count
             FROM tal_conversations c
             WHERE c.title LIKE ? ESCAPE '\\'
                OR EXISTS (SELECT 1 FROM tal_messages m WHERE m.conversation_id = c.id AND m.content LIKE ? ESCAPE '\\')
             ORDER BY c.updated_at DESC LIMIT ?`,
            pattern, pattern, opts.limit ?? 50,
          );
        })()
      : this.db.all<ListRow>(
          `SELECT c.id, c.title, c.created_at, c.updated_at, c.doc_protected,
             (SELECT count(*) FROM tal_messages m WHERE m.conversation_id = c.id) AS message_count
           FROM tal_conversations c ORDER BY c.updated_at DESC LIMIT ?`,
          opts.limit ?? 200,
        );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      created_at: r.created_at,
      updated_at: r.updated_at,
      message_count: r.message_count,
      ...(r.doc_protected === 1 ? { doc_protected: true } : {}),
    }));
  }

  get(id: string): ConversationRecord | null {
    const row = this.db.one<ConversationRow>(`SELECT * FROM tal_conversations WHERE id = ?`, id);
    return row ? toConversationRecord(row) : null;
  }

  require(id: string): ConversationRecord {
    const c = this.get(id);
    if (!c) throw new NotFoundError("Conversation not found");
    return c;
  }

  create(title = "New conversation"): ConversationRecord {
    const ts = now();
    const c: ConversationRecord = {
      id: newId(),
      title,
      created_at: ts,
      updated_at: ts,
      doc_protected: false,
      summary: null,
      summary_upto: null,
      summary_upto_id: null,
      summary_upto_offset: null,
      doc_protected_at: null,
      doc_protected_reason: null,
    };
    this.db.run(
      `INSERT INTO tal_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
      c.id, c.title, c.created_at, c.updated_at,
    );
    return c;
  }

  /**
   * Monotonically marks a conversation as having consumed protected document content or metadata.
   * Once set, this flag is never cleared across turns, retries, summaries, restarts, or file deletions.
   */
  markDocumentProtected(id: string, reason: string): void {
    const ts = now();
    this.db.run(
      `UPDATE tal_conversations
       SET doc_protected = 1,
           doc_protected_at = coalesce(doc_protected_at, ?),
           doc_protected_reason = coalesce(doc_protected_reason, ?)
       WHERE id = ?`,
      ts,
      reason.slice(0, 64),
      id,
    );
  }

  isDocumentProtected(id: string): boolean {
    return this.db.one<{ p: number }>(`SELECT doc_protected AS p FROM tal_conversations WHERE id = ?`, id)?.p === 1;
  }

  rename(id: string, title: string): ConversationRecord {
    this.require(id);
    this.db.run(`UPDATE tal_conversations SET title = ?, updated_at = ? WHERE id = ?`, title, now(), id);
    return this.require(id);
  }

  touch(id: string): void {
    this.db.run(`UPDATE tal_conversations SET updated_at = ? WHERE id = ?`, now(), id);
  }

  setSummary(id: string, summary: string, upto: string, uptoId: string, uptoOffset: number | null = null): void {
    this.db.run(
      `UPDATE tal_conversations SET summary = ?, summary_upto = ?, summary_upto_id = ?, summary_upto_offset = ? WHERE id = ?`,
      summary, upto, uptoId, uptoOffset, id,
    );
  }

  delete(id: string): void {
    this.require(id);
    this.db.transaction(() => {
      this.db.run(`DELETE FROM tal_chat_turns WHERE user_message_id IN (SELECT id FROM tal_messages WHERE conversation_id = ?)`, id);
      this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id IN (SELECT id FROM tal_messages WHERE conversation_id = ?)`, id);
      this.db.run(`DELETE FROM tal_chat_turn_uncertainty WHERE user_message_id IN (SELECT id FROM tal_messages WHERE conversation_id = ?)`, id);
      this.db.run(`DELETE FROM tal_pending_actions WHERE conversation_id = ?`, id);
      this.db.run(`DELETE FROM tal_task_plan_drafts WHERE conversation_id = ?`, id);
      this.db.run(`DELETE FROM tal_message_files WHERE message_id IN (SELECT id FROM tal_messages WHERE conversation_id = ?)`, id);
      this.db.run(`DELETE FROM tal_message_citations WHERE message_id IN (SELECT id FROM tal_messages WHERE conversation_id = ?)`, id);
      this.db.run(`DELETE FROM tal_messages WHERE conversation_id = ?`, id);
      this.db.run(`DELETE FROM tal_conversations WHERE id = ?`, id);
    });
  }

  deleteAll(): number {
    return this.db.transaction(() => {
      this.db.run(`DELETE FROM tal_chat_turns`);
      this.db.run(`DELETE FROM tal_chat_tool_runs`);
      this.db.run(`DELETE FROM tal_chat_turn_uncertainty`);
      this.db.run(`DELETE FROM tal_pending_actions`);
      this.db.run(`DELETE FROM tal_task_plan_drafts`);
      this.db.run(`DELETE FROM tal_message_files`);
      this.db.run(`DELETE FROM tal_message_citations`);
      this.db.run(`DELETE FROM tal_messages`);
      return this.db.run(`DELETE FROM tal_conversations`).changes;
    });
  }

  messages(conversationId: string, opts: { limit?: number; after?: string } = {}): ChatMessage[] {
    const rows = opts.after
      ? this.db.all<MessageRow>(
          `SELECT * FROM tal_messages WHERE conversation_id = ? AND created_at > ? ORDER BY created_at ASC, rowid ASC`,
          conversationId, opts.after,
        )
      : this.db.all<MessageRow>(
          `SELECT * FROM (SELECT *, rowid AS rid FROM tal_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)
           ORDER BY created_at ASC, rid ASC`,
          conversationId, opts.limit ?? 500,
        );
    return rows.map(toMessage);
  }

  /**
   * Returns up to `limit` most recent eligible messages chronologically at/after `cursor`,
   * plus `alwaysIncludeId` (the active owner message) when provided. Uses `(created_at, rowid)`
   * keyset ordering so messages sharing identical timestamps remain stable even when `cursor`
   * precedes the recent window.
   */
  recentContextMessages(
    conversationId: string,
    cursor: SummaryCursorQuery,
    opts: { limit?: number; alwaysIncludeId?: string } = {},
  ): ChatMessage[] {
    const limit = opts.limit ?? 200;
    const cursorRow = cursor.messageId
      ? this.db.one<{ created_at: string; rid: number; content: string }>(
          `SELECT created_at, rowid AS rid, content FROM tal_messages WHERE conversation_id = ? AND id = ?`,
          conversationId,
          cursor.messageId,
        )
      : null;
    const hasPartial =
      cursorRow !== null
      && typeof cursor.offset === "number"
      && Number.isInteger(cursor.offset)
      && cursor.offset > 0
      && cursor.offset < cursorRow.content.length;

    const where: string[] = [`conversation_id = ?`, `(role = 'user' OR status = 'complete')`];
    const params: unknown[] = [conversationId];
    if (opts.alwaysIncludeId) {
      where.push(`id <> ?`);
      params.push(opts.alwaysIncludeId);
    }
    if (cursorRow) {
      where.push(hasPartial ? `(created_at > ? OR (created_at = ? AND rowid >= ?))` : `(created_at > ? OR (created_at = ? AND rowid > ?))`);
      params.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    } else if (cursor.createdAt) {
      // Legacy timestamp-only summary (`messageId === null`) resumes strictly after `createdAt`.
      // If a referenced cursor message was deleted, resume conservatively at `>= createdAt`.
      where.push(cursor.messageId === null ? `created_at > ?` : `created_at >= ?`);
      params.push(cursor.createdAt);
    }

    const rows = this.db.all<MessageRow>(
      `SELECT * FROM (
         SELECT *, rowid AS rid FROM tal_messages
         WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       ) ORDER BY created_at ASC, rid ASC`,
      ...params,
      limit,
    );
    const result = rows.map(toMessage);
    if (opts.alwaysIncludeId) {
      const latest = this.db.one<MessageRow>(`SELECT * FROM tal_messages WHERE conversation_id = ? AND id = ?`, conversationId, opts.alwaysIncludeId);
      if (latest) result.push(toMessage(latest));
    }
    return result;
  }

  /**
   * Keyset-paginates bounded unsummarized historical messages in chronological `(created_at, rowid)`
   * order from `cursor` strictly before `beforeMessageId`. Never loads the full conversation and
   * works identically when `cursor` lies outside the recent context window.
   */
  unsummarizedBacklog(
    conversationId: string,
    cursor: SummaryCursorQuery,
    opts: { beforeMessageId: string; limit?: number },
  ): UnsummarizedBacklog {
    const limit = Math.max(1, opts.limit ?? 64);
    const beforeRow = this.db.one<{ created_at: string; rid: number }>(
      `SELECT created_at, rowid AS rid FROM tal_messages WHERE conversation_id = ? AND id = ?`,
      conversationId,
      opts.beforeMessageId,
    );
    if (!beforeRow) return { messages: [], startOffset: 0, hasMore: false };

    const cursorRow = cursor.messageId
      ? this.db.one<{ created_at: string; rid: number; content: string }>(
          `SELECT created_at, rowid AS rid, content FROM tal_messages WHERE conversation_id = ? AND id = ?`,
          conversationId,
          cursor.messageId,
        )
      : null;
    const hasPartial =
      cursorRow !== null
      && typeof cursor.offset === "number"
      && Number.isInteger(cursor.offset)
      && cursor.offset > 0
      && cursor.offset < cursorRow.content.length;

    const where: string[] = [
      `conversation_id = ?`,
      `(role = 'user' OR status = 'complete')`,
      `(trim(content) <> '' OR tools <> '[]')`,
      `(created_at < ? OR (created_at = ? AND rowid < ?))`,
    ];
    const params: unknown[] = [conversationId, beforeRow.created_at, beforeRow.created_at, beforeRow.rid];

    if (cursorRow) {
      where.push(hasPartial ? `(created_at > ? OR (created_at = ? AND rowid >= ?))` : `(created_at > ? OR (created_at = ? AND rowid > ?))`);
      params.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    } else if (cursor.createdAt) {
      where.push(cursor.messageId === null ? `created_at > ?` : `created_at >= ?`);
      params.push(cursor.createdAt);
    }

    const rows = this.db.all<MessageRow>(
      `SELECT * FROM tal_messages
       WHERE ${where.join(" AND ")}
       ORDER BY created_at ASC, rowid ASC
       LIMIT ?`,
      ...params,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).map(toMessage);
    const startOffset =
      hasPartial && messages.length > 0 && messages[0]!.id === cursor.messageId ? cursor.offset! : 0;
    return { messages, startOffset, hasMore };
  }

  addMessage(input: {
    conversation_id: string;
    role: "user" | "assistant";
    content: string;
    tools?: ToolActivity[];
    status?: ChatMessage["status"];
    error?: string | null;
    id?: string;
  }): ChatMessage {
    const message: ChatMessage = {
      id: input.id ?? newId(),
      conversation_id: input.conversation_id,
      role: input.role,
      content: input.content,
      tools: input.tools ?? [],
      status: input.status ?? "complete",
      error: input.error ?? null,
      created_at: now(),
      source: "chat",
    };
    this.db.run(
      `INSERT INTO tal_messages (id, conversation_id, role, content, tools, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      message.id, message.conversation_id, message.role, message.content, JSON.stringify(message.tools),
      message.status, message.error, message.created_at,
    );
    this.touch(input.conversation_id);
    return message;
  }

  deleteMessage(id: string): void {
    this.db.transaction(() => {
      this.db.run(`DELETE FROM tal_chat_turns WHERE user_message_id = ?`, id);
      this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id = ?`, id);
      this.db.run(`DELETE FROM tal_chat_turn_uncertainty WHERE user_message_id = ?`, id);
      this.db.run(`DELETE FROM tal_message_files WHERE message_id = ?`, id);
      this.db.run(`DELETE FROM tal_message_citations WHERE message_id = ?`, id);
      this.db.run(`DELETE FROM tal_messages WHERE id = ?`, id);
    });
  }

  lastMessage(conversationId: string): ChatMessage | null {
    const row = this.db.one<MessageRow>(
      `SELECT * FROM tal_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      conversationId,
    );
    return row ? toMessage(row) : null;
  }
}
