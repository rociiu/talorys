import type { Database } from "../db/database";
import type { ToolActivity } from "@talorys/shared";

interface Outcome {
  output: unknown;
  approvalId?: string;
  planId?: string;
}

interface ToolRun {
  tool: string;
  outcome: string | null;
  label: string;
}

/** Durable execution receipts scoped to one owner message, independent of provider call ids. */
export class ToolJournal {
  constructor(private readonly db: Database, private readonly userMessageId: string) {}

  get(signature: string): Outcome | "uncertain" | null {
    const row = this.db.one<ToolRun>(`SELECT tool, outcome, label FROM tal_chat_tool_runs WHERE user_message_id = ? AND signature = ?`, this.userMessageId, signature);
    if (!row) return null;
    return row.outcome === null ? "uncertain" : JSON.parse(row.outcome) as Outcome;
  }

  claim(signature: string, tool: string, label: string): void {
    this.db.run(`INSERT INTO tal_chat_tool_runs (user_message_id, signature, tool, label) VALUES (?, ?, ?, ?)`, this.userMessageId, signature, tool, label);
  }

  complete(signature: string, outcome: Outcome): void {
    this.db.run(`UPDATE tal_chat_tool_runs SET outcome = ? WHERE user_message_id = ? AND signature = ?`, JSON.stringify(outcome), this.userMessageId, signature);
  }

  /** Receipts surviving a provider failure or runtime restart. */
  entries(): { signature: string; activity: ToolActivity; outcome: Outcome | null }[] {
    const rows = this.db.all<ToolRun & { signature: string }>(`SELECT * FROM tal_chat_tool_runs WHERE user_message_id = ? ORDER BY rowid`, this.userMessageId);
    return rows.map((row) => ({
      signature: row.signature,
      activity: {
        id: `receipt-${row.signature}`, name: row.tool, label: row.label,
        status: row.outcome === null ? "error" : "success",
        ...(row.outcome === null ? { error: "Execution outcome is uncertain. Check your data before trying again." } : {}),
      },
      outcome: row.outcome === null ? null : JSON.parse(row.outcome) as Outcome,
    }));
  }

  remove(signature: string): void {
    this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id = ? AND signature = ?`, this.userMessageId, signature);
  }

  clear(): void {
    this.db.run(`DELETE FROM tal_chat_tool_runs WHERE user_message_id = ?`, this.userMessageId);
  }
}
