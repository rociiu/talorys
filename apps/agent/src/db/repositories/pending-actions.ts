import { type ChatMessage, MCP_TOOL_PREFIX, type PendingAction, WEB_SEARCH_TOOL } from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { decodeTools } from "./conversations";

/** How long the owner has to approve a proposed destructive action. */
export const PENDING_ACTION_TTL_MS = 30 * 60_000;

export interface StoredPendingAction {
  id: string;
  conversation_id: string;
  tool: string;
  target_id: string;
  /** Hash of the target as it was when proposed; null rows (from before this column) can't be approved. */
  target_version: string | null;
  summary: string;
  payload: string | null;
  preview: string | null;
  /** What an approved external call (MCP or web search) returned, shortened. */
  result: string | null;
  status: "pending" | "approved" | "cancelled" | "failed";
  error: string | null;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  claimed_at: string | null;
}

function present(row: StoredPendingAction): PendingAction {
  const expired = row.status === "pending" && !row.claimed_at && row.expires_at <= now();
  const action: PendingAction = { id: row.id, summary: row.summary, status: row.status === "pending" && row.claimed_at ? "executing" : expired ? "expired" : row.status, error: row.error, expires_at: row.expires_at };
  if (row.preview !== null) action.preview = row.preview;
  if (row.tool.startsWith(MCP_TOOL_PREFIX) || row.tool === WEB_SEARCH_TOOL) action.kind = "external";
  if (row.result) action.result = row.result;
  return action;
}

/**
 * Destructive actions proposed by the agent. The agent can only create them; running one
 * requires the owner to approve that exact id through the API.
 */
export class PendingActionRepository {
  constructor(private readonly db: Database) {}

  create(input: { conversation_id: string; tool: string; target_id: string; target_version: string | null; summary: string; payload: string | null; preview?: string | null }): PendingAction {
    const createdAt = now();
    const row: StoredPendingAction = {
      id: newId(),
      ...input,
      preview: input.preview ?? null,
      result: null,
      status: "pending",
      error: null,
      created_at: createdAt,
      expires_at: new Date(Date.parse(createdAt) + PENDING_ACTION_TTL_MS).toISOString(),
      resolved_at: null,
      claimed_at: null,
    };
    this.db.run(
      `INSERT INTO tal_pending_actions (id, conversation_id, tool, target_id, target_version, summary, payload, preview, status, error, created_at, expires_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`,
      row.id, row.conversation_id, row.tool, row.target_id, row.target_version, row.summary, row.payload, row.preview, row.created_at, row.expires_at,
    );
    this.db.run(`DELETE FROM tal_pending_actions WHERE created_at < ?`, new Date(Date.now() - 30 * 86_400_000).toISOString());
    return present(row);
  }

  get(id: string): StoredPendingAction | null {
    return this.db.one<StoredPendingAction>(`SELECT * FROM tal_pending_actions WHERE id = ?`, id);
  }

  view(id: string): PendingAction | null {
    const row = this.get(id);
    return row ? present(row) : null;
  }

  /**
   * Atomically moves a pending, unexpired action to `status`. Returns false if it was
   * already resolved or has expired, so an action can run at most once.
   */
  resolve(id: string, status: "cancelled"): boolean {
    const at = now();
    const resolved =
      this.db.run(
        `UPDATE tal_pending_actions SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending' AND claimed_at IS NULL AND expires_at > ?`,
        status, at, id, at,
      ).changes === 1;
    if (resolved) this.syncMessage(id);
    return resolved;
  }

  /** Claims exactly once, leaving the result unresolved until execution finishes. */
  claim(id: string): boolean {
    const at = now();
    const claimed = this.db.run(
      `UPDATE tal_pending_actions SET claimed_at = ? WHERE id = ? AND status = 'pending' AND claimed_at IS NULL AND expires_at > ?`,
      at, id, at,
    ).changes === 1;
    if (claimed) this.syncMessage(id);
    return claimed;
  }

  markApproved(id: string, result?: string): void {
    this.db.run(`UPDATE tal_pending_actions SET status = 'approved', resolved_at = ?, result = ? WHERE id = ? AND status = 'pending' AND claimed_at IS NOT NULL`, now(), result?.slice(0, 2000) ?? null, id);
    this.syncMessage(id);
  }

  /** External calls may have executed before an interruption. Never dispatch them again. */
  recoverInterrupted(): void {
    const rows = this.db.all<{ id: string }>(`SELECT id FROM tal_pending_actions WHERE status = 'pending' AND claimed_at IS NOT NULL`);
    for (const row of rows) this.markFailed(row.id, "Execution was interrupted. Check the target or external service before trying again.");
  }

  /** Refreshes approval cards stored on messages with each action's current status. */
  withCurrentStatus(messages: ChatMessage[]): ChatMessage[] {
    return messages.map((m) =>
      m.tools.some((t) => t.approval)
        ? { ...m, tools: m.tools.map((t) => (t.approval ? { ...t, approval: this.view(t.approval.id) ?? lapsed(t.approval) } : t)) }
        : m,
    );
  }

  markFailed(id: string, error: string): void {
    this.db.run(`UPDATE tal_pending_actions SET status = 'failed', error = ?, resolved_at = ? WHERE id = ?`, error.slice(0, 300), now(), id);
    this.syncMessage(id);
  }

  /**
   * Copies an action's latest status into the chat message that shows it. Actions are pruned
   * after 30 days, and the message's copy is what the card and the model see after that.
   */
  private syncMessage(id: string): void {
    const row = this.get(id);
    if (!row) return;
    const action = present(row);
    const messages = this.db.all<{ id: string; tools: string }>(
      `SELECT id, tools FROM tal_messages WHERE conversation_id = ? AND tools LIKE ?`,
      row.conversation_id, `%${id}%`,
    );
    for (const m of messages) {
      const tools = decodeTools(m.tools).map((t) => (t.approval?.id === id ? { ...t, approval: action } : t));
      this.db.run(`UPDATE tal_messages SET tools = ? WHERE id = ?`, JSON.stringify(tools), m.id);
    }
  }
}

/** A message's copy of a pruned action. One still pending was never approved and has long expired. */
const lapsed = (action: PendingAction): PendingAction => (action.status === "pending" ? { ...action, status: "expired" } : action.status === "executing" ? { ...action, status: "failed", error: "Execution outcome is unknown." } : action);
