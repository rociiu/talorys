import type { Database } from "../db/database";
import type { ToolActivity } from "@talorys/shared";
import { decodeTools } from "../db/repositories/conversations";

export interface ToolOutcome {
  output: unknown;
  approvalId?: string;
  planId?: string;
}

export interface TurnUncertainty {
  reason: string;
  tools: ToolActivity[];
  recorded_at: string;
}

interface ToolRun {
  tool: string;
  outcome: string | null;
  label: string;
}

interface TurnUncertaintyRow {
  reason: string;
  tools: string;
  recorded_at: string;
}

/** Durable execution receipts and turn-level uncertainty scoped to one owner message, independent of provider call ids. */
export class ToolJournal {
  constructor(private readonly db: Database, private readonly userMessageId: string) {}

  get(signature: string): ToolOutcome | "uncertain" | null {
    const row = this.db.one<ToolRun>(`SELECT tool, outcome, label FROM tal_chat_tool_runs WHERE user_message_id = ? AND signature = ?`, this.userMessageId, signature);
    if (!row) return null;
    return row.outcome === null ? "uncertain" : JSON.parse(row.outcome) as ToolOutcome;
  }

  claim(signature: string, tool: string, label: string): void {
    this.db.run(`INSERT INTO tal_chat_tool_runs (user_message_id, signature, tool, label) VALUES (?, ?, ?, ?)`, this.userMessageId, signature, tool, label);
  }

  complete(signature: string, outcome: ToolOutcome): boolean {
    return (
      this.db.run(
        `UPDATE tal_chat_tool_runs SET outcome = ? WHERE user_message_id = ? AND signature = ? AND outcome IS NULL`,
        JSON.stringify(outcome),
        this.userMessageId,
        signature,
      ).changes === 1
    );
  }

  /** Durable turn-level uncertainty (for example, a legacy interrupted write without receipts). */
  uncertainty(): TurnUncertainty | null {
    const row = this.db.one<TurnUncertaintyRow>(
      `SELECT reason, tools, recorded_at FROM tal_chat_turn_uncertainty WHERE user_message_id = ?`,
      this.userMessageId,
    );
    if (!row) return null;
    return {
      reason: row.reason,
      tools: decodeTools(row.tools),
      recorded_at: row.recorded_at,
    };
  }

  /** Persists turn-level uncertainty and its tool evidence without overwriting existing evidence. */
  markUncertain(reason: string, tools: ToolActivity[]): void {
    this.db.run(
      `INSERT OR IGNORE INTO tal_chat_turn_uncertainty (user_message_id, reason, tools, recorded_at) VALUES (?, ?, ?, ?)`,
      this.userMessageId,
      reason,
      JSON.stringify(tools),
      new Date().toISOString(),
    );
  }

  /** Receipts surviving a provider failure or runtime restart. */
  entries(): { signature: string; activity: ToolActivity; outcome: ToolOutcome | null }[] {
    const rows = this.db.all<ToolRun & { signature: string }>(`SELECT * FROM tal_chat_tool_runs WHERE user_message_id = ? ORDER BY rowid`, this.userMessageId);
    return rows.map((row) => ({
      signature: row.signature,
      activity: {
        id: `receipt-${row.signature}`, name: row.tool, label: row.label,
        status: row.outcome === null ? "error" : "success",
        ...(row.outcome === null ? { error: "Execution outcome is uncertain. Check your data before trying again." } : {}),
      },
      outcome: row.outcome === null ? null : JSON.parse(row.outcome) as ToolOutcome,
    }));
  }

  remove(signature: string): void {
    this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id = ? AND signature = ?`, this.userMessageId, signature);
  }

  clear(): void {
    this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id = ?`, this.userMessageId);
  }
}
