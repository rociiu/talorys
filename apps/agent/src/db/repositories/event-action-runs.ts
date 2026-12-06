import type { EventActionRun, EventActionRunStatus, EventActionType, EventApprovalItem } from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { NotFoundError } from "../../api/errors";

export interface EventActionRunRow {
  id: string;
  event_id: string;
  rule_id: string | null;
  rule_name: string;
  rule_version: number;
  action_id: string;
  action_type: EventActionType;
  status: EventActionRunStatus;
  idempotency_key: string;
  attempts: number;
  target_entity_type: EventActionRun["target_entity_type"];
  target_entity_id: string | null;
  rendered_preview: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export function toActionRun(row: EventActionRunRow): EventActionRun {
  let preview: Record<string, unknown> | null = null;
  if (row.rendered_preview) {
    try {
      preview = JSON.parse(row.rendered_preview) as Record<string, unknown>;
    } catch {
      preview = null;
    }
  }
  return {
    id: row.id,
    event_id: row.event_id,
    rule_id: row.rule_id,
    rule_name: row.rule_name,
    rule_version: row.rule_version,
    action_id: row.action_id,
    action_type: row.action_type,
    status: row.status,
    idempotency_key: row.idempotency_key,
    attempts: row.attempts,
    target_entity_type: row.target_entity_type,
    target_entity_id: row.target_entity_id,
    rendered_preview: preview,
    error: row.error,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
  };
}

export class EventActionRunRepository {
  constructor(private readonly db: Database) {}

  get(id: string): EventActionRun | null {
    const row = this.db.one<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE id = ?`, id);
    return row ? toActionRun(row) : null;
  }

  require(id: string): EventActionRun {
    const run = this.get(id);
    if (!run) throw new NotFoundError("Event action run not found.");
    return run;
  }

  getByIdempotencyKey(key: string): EventActionRun | null {
    const row = this.db.one<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE idempotency_key = ?`, key);
    return row ? toActionRun(row) : null;
  }

  listForEvent(eventId: string): EventActionRun[] {
    return this.db
      .all<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE event_id = ? ORDER BY created_at ASC, rowid ASC`, eventId)
      .map(toActionRun);
  }

  /** Creates or fetches an action run by idempotency key so retries never duplicate runs. */
  ensureRun(input: {
    event_id: string;
    rule_id: string | null;
    rule_name: string;
    rule_version: number;
    action_id: string;
    action_type: EventActionType;
    idempotency_key: string;
    rendered_preview?: Record<string, unknown> | null;
  }): EventActionRun {
    const existing = this.getByIdempotencyKey(input.idempotency_key);
    if (existing) return existing;
    const id = newId();
    const ts = now();
    this.db.run(
      `INSERT INTO tal_event_action_runs (
        id, event_id, rule_id, rule_name, rule_version, action_id, action_type,
        status, idempotency_key, attempts, rendered_preview, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING`,
      id,
      input.event_id,
      input.rule_id,
      input.rule_name,
      input.rule_version,
      input.action_id,
      input.action_type,
      input.idempotency_key,
      input.rendered_preview ? JSON.stringify(input.rendered_preview) : null,
      ts,
    );
    return this.getByIdempotencyKey(input.idempotency_key)!;
  }

  markRunning(id: string, renderedPreview?: Record<string, unknown> | null): void {
    this.db.run(
      `UPDATE tal_event_action_runs SET status = 'running', attempts = attempts + 1, started_at = ?, rendered_preview = coalesce(?, rendered_preview), error = NULL WHERE id = ?`,
      now(),
      renderedPreview ? JSON.stringify(renderedPreview) : null,
      id,
    );
  }

  markResult(
    id: string,
    patch: {
      status: EventActionRunStatus;
      target_entity_type?: EventActionRun["target_entity_type"];
      target_entity_id?: string | null;
      rendered_preview?: Record<string, unknown> | null;
      error?: string | null;
    },
  ): void {
    this.db.run(
      `UPDATE tal_event_action_runs SET
        status = ?,
        target_entity_type = coalesce(?, target_entity_type),
        target_entity_id = coalesce(?, target_entity_id),
        rendered_preview = coalesce(?, rendered_preview),
        error = ?,
        finished_at = CASE WHEN ? IN ('succeeded','failed','skipped','cancelled') THEN ? ELSE finished_at END
       WHERE id = ?`,
      patch.status,
      patch.target_entity_type ?? null,
      patch.target_entity_id ?? null,
      patch.rendered_preview ? JSON.stringify(patch.rendered_preview) : null,
      patch.error ? patch.error.slice(0, 1000) : null,
      patch.status,
      now(),
      id,
    );
  }

  /** Atomically claims an awaiting_approval run so concurrent approvals execute at most once. */
  claimApproval(id: string): boolean {
    return (
      this.db.run(
        `UPDATE tal_event_action_runs SET status = 'running', attempts = attempts + 1, started_at = ? WHERE id = ? AND status = 'awaiting_approval'`,
        now(),
        id,
      ).changes > 0
    );
  }

  countAwaitingApproval(): number {
    return (
      this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_event_action_runs WHERE status = 'awaiting_approval'`)?.n ?? 0
    );
  }

  listPendingApprovals(limit = 50): EventApprovalItem[] {
    interface JoinedRow extends EventActionRunRow {
      ev_source_id: string;
      ev_source_name: string;
      ev_source_type: EventApprovalItem["event"]["source_type"];
      ev_event_type: string;
      ev_title: string;
      ev_received_at: string;
      ev_ai_classification: string | null;
    }
    const rows = this.db.all<JoinedRow>(
      `SELECT r.*,
         e.source_id AS ev_source_id, e.source_name AS ev_source_name, e.source_type AS ev_source_type,
         e.event_type AS ev_event_type, e.title AS ev_title, e.received_at AS ev_received_at,
         e.ai_classification AS ev_ai_classification
       FROM tal_event_action_runs r
       JOIN tal_events e ON e.id = r.event_id
       WHERE r.status = 'awaiting_approval'
       ORDER BY r.created_at DESC
       LIMIT ?`,
      limit,
    );
    return rows.map((row) => ({
      run: toActionRun(row),
      event: {
        id: row.event_id,
        source_id: row.ev_source_id,
        source_name: row.ev_source_name,
        source_type: row.ev_source_type,
        event_type: row.ev_event_type,
        title: row.ev_title,
        received_at: row.ev_received_at,
        ai_classification: row.ev_ai_classification ? JSON.parse(row.ev_ai_classification) : null,
      },
    }));
  }

  cancelPendingForSource(sourceId: string, reason: string): number {
    return this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'cancelled', error = ?, finished_at = ?
       WHERE status IN ('pending', 'running') AND event_id IN (SELECT id FROM tal_events WHERE source_id = ?)`,
      reason.slice(0, 500),
      now(),
      sourceId,
    ).changes;
  }
}
