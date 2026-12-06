import type { EventActionRun, EventActionRunStatus, EventActionType, EventApprovalItem, EventRuleAction } from "@talorys/shared";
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
  action_config: string | null;
  source_auth_revision: number;
  approval_expires_at: string | null;
  is_imported: number;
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

export interface EventActionRunInternal extends EventActionRun {
  action_config: EventRuleAction | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toActionRun(row: EventActionRunRow): EventActionRun {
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
    rendered_preview: parseJson<Record<string, unknown> | null>(row.rendered_preview, null),
    source_auth_revision: row.source_auth_revision ?? 0,
    approval_expires_at: row.approval_expires_at ?? null,
    is_imported: row.is_imported === 1,
    error: row.error,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
  };
}

export function toActionRunInternal(row: EventActionRunRow): EventActionRunInternal {
  return {
    ...toActionRun(row),
    action_config: parseJson<EventRuleAction | null>(row.action_config, null),
  };
}

export class EventActionRunRepository {
  constructor(private readonly db: Database) {}

  getRow(id: string): EventActionRunRow | null {
    return this.db.one<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE id = ?`, id);
  }

  get(id: string): EventActionRun | null {
    const row = this.getRow(id);
    return row ? toActionRun(row) : null;
  }

  getInternal(id: string): EventActionRunInternal | null {
    const row = this.getRow(id);
    return row ? toActionRunInternal(row) : null;
  }

  require(id: string): EventActionRun {
    const run = this.get(id);
    if (!run) throw new NotFoundError("Event action run not found.");
    return run;
  }

  getByIdempotencyKey(key: string): EventActionRunInternal | null {
    const row = this.db.one<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE idempotency_key = ?`, key);
    return row ? toActionRunInternal(row) : null;
  }

  listForEvent(eventId: string): EventActionRun[] {
    return this.db
      .all<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE event_id = ? ORDER BY created_at ASC, rowid ASC`, eventId)
      .map(toActionRun);
  }

  listInternalForEvent(eventId: string): EventActionRunInternal[] {
    return this.db
      .all<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE event_id = ? ORDER BY created_at ASC, rowid ASC`, eventId)
      .map(toActionRunInternal);
  }

  /** Persists a planned action run under its stable execution idempotency key (never overwriting existing state). */
  ensureRun(input: {
    event_id: string;
    rule_id: string | null;
    rule_name: string;
    rule_version: number;
    action_id: string;
    action_type: EventActionType;
    action_config?: EventRuleAction | null;
    source_auth_revision?: number;
    approval_expires_at?: string | null;
    status?: EventActionRunStatus;
    idempotency_key: string;
    rendered_preview?: Record<string, unknown> | null;
  }): EventActionRunInternal {
    const existing = this.getByIdempotencyKey(input.idempotency_key);
    if (existing) return existing;
    const id = newId();
    const ts = now();
    this.db.run(
      `INSERT INTO tal_event_action_runs (
        id, event_id, rule_id, rule_name, rule_version, action_id, action_type,
        action_config, source_auth_revision, approval_expires_at, is_imported,
        status, idempotency_key, attempts, rendered_preview, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING`,
      id,
      input.event_id,
      input.rule_id,
      input.rule_name,
      input.rule_version,
      input.action_id,
      input.action_type,
      input.action_config ? JSON.stringify(input.action_config) : null,
      input.source_auth_revision ?? 0,
      input.approval_expires_at ?? null,
      input.status ?? "pending",
      input.idempotency_key,
      input.rendered_preview ? JSON.stringify(input.rendered_preview) : null,
      ts,
    );
    return this.getByIdempotencyKey(input.idempotency_key)!;
  }

  markRunning(id: string, renderedPreview?: Record<string, unknown> | null): boolean {
    return (
      this.db.run(
        `UPDATE tal_event_action_runs
         SET status = 'running', attempts = attempts + 1, started_at = ?, rendered_preview = coalesce(?, rendered_preview), error = NULL
         WHERE id = ? AND status IN ('pending', 'failed')`,
        now(),
        renderedPreview ? JSON.stringify(renderedPreview) : null,
        id,
      ).changes > 0
    );
  }

  markResult(
    id: string,
    patch: {
      status: EventActionRunStatus;
      target_entity_type?: EventActionRun["target_entity_type"];
      target_entity_id?: string | null;
      rendered_preview?: Record<string, unknown> | null;
      approval_expires_at?: string | null;
      error?: string | null;
    },
  ): void {
    this.db.run(
      `UPDATE tal_event_action_runs SET
        status = ?,
        target_entity_type = coalesce(?, target_entity_type),
        target_entity_id = coalesce(?, target_entity_id),
        rendered_preview = coalesce(?, rendered_preview),
        approval_expires_at = coalesce(?, approval_expires_at),
        error = ?,
        finished_at = CASE WHEN ? IN ('succeeded','failed','skipped','cancelled') THEN ? ELSE finished_at END
       WHERE id = ?`,
      patch.status,
      patch.target_entity_type ?? null,
      patch.target_entity_id ?? null,
      patch.rendered_preview ? JSON.stringify(patch.rendered_preview) : null,
      patch.approval_expires_at ?? null,
      patch.error ? patch.error.slice(0, 1000) : null,
      patch.status,
      now(),
      id,
    );
  }

  /** Atomically claims an awaiting_approval run (optionally reserving a target_entity_id). */
  claimApproval(id: string, reservedEntityId?: string): boolean {
    return (
      this.db.run(
        `UPDATE tal_event_action_runs
         SET status = 'running', attempts = attempts + 1, started_at = ?,
             target_entity_id = coalesce(target_entity_id, ?)
         WHERE id = ? AND status = 'awaiting_approval' AND is_imported = 0`,
        now(),
        reservedEntityId ?? null,
        id,
      ).changes > 0
    );
  }

  countAwaitingApproval(): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_event_action_runs WHERE status = 'awaiting_approval' AND is_imported = 0`,
      )?.n ?? 0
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
       WHERE r.status = 'awaiting_approval' AND r.is_imported = 0 AND e.is_imported = 0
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
        ai_classification: parseJson(row.ev_ai_classification, null),
      },
    }));
  }

  /**
   * Cancels ALL unfinished/retryable actions (`pending`, `running`, `awaiting_approval`, AND `failed`)
   * for a disabled, deleted, or re-authorized source. Preserves historical `succeeded` runs and retains
   * prior failure context when cancelling a failed run. Returns affected event IDs for reconciliation.
   */
  cancelUnfinishedForSource(
    sourceId: string,
    reason: string,
    opts: { belowAuthRevision?: number } = {},
  ): { count: number; eventIds: string[] } {
    const revClause = opts.belowAuthRevision !== undefined ? ` AND r.source_auth_revision < ?` : "";
    const params: unknown[] = opts.belowAuthRevision !== undefined ? [sourceId, opts.belowAuthRevision] : [sourceId];
    const affected = this.db.all<{ event_id: string }>(
      `SELECT DISTINCT r.event_id FROM tal_event_action_runs r
       JOIN tal_events e ON e.id = r.event_id
       WHERE e.source_id = ? AND r.is_imported = 0 AND r.status IN ('pending', 'running', 'awaiting_approval', 'failed')${revClause}`,
      ...params,
    );
    if (affected.length === 0) return { count: 0, eventIds: [] };
    const shortReason = reason.slice(0, 500);
    const updateRevClause = opts.belowAuthRevision !== undefined ? ` AND source_auth_revision < ?` : "";
    const updateParams: unknown[] = opts.belowAuthRevision !== undefined ? [sourceId, opts.belowAuthRevision] : [sourceId];
    const { changes } = this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'cancelled',
           error = CASE WHEN status = 'failed' AND error IS NOT NULL THEN substr(error || ' (Revoked: ' || ? || ')', 1, 1000) ELSE ? END,
           finished_at = ?
       WHERE is_imported = 0 AND status IN ('pending', 'running', 'awaiting_approval', 'failed')
         AND event_id IN (SELECT id FROM tal_events WHERE source_id = ?)${updateRevClause}`,
      shortReason,
      shortReason,
      now(),
      ...updateParams,
    );
    return { count: changes, eventIds: affected.map((a) => a.event_id) };
  }

  /** Cancels AI-generated approvals and failed AI runs (`rule_id IS NULL`) when AI classification is disabled for a source. */
  cancelAiApprovalsForSource(sourceId: string, reason: string): { count: number; eventIds: string[] } {
    const affected = this.db.all<{ event_id: string }>(
      `SELECT DISTINCT r.event_id FROM tal_event_action_runs r
       JOIN tal_events e ON e.id = r.event_id
       WHERE e.source_id = ? AND r.rule_id IS NULL AND r.is_imported = 0 AND r.status IN ('pending', 'running', 'awaiting_approval', 'failed')`,
      sourceId,
    );
    if (affected.length === 0) return { count: 0, eventIds: [] };
    const shortReason = reason.slice(0, 500);
    const { changes } = this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'cancelled',
           error = CASE WHEN status = 'failed' AND error IS NOT NULL THEN substr(error || ' (Revoked: ' || ? || ')', 1, 1000) ELSE ? END,
           finished_at = ?
       WHERE rule_id IS NULL AND is_imported = 0 AND status IN ('pending', 'running', 'awaiting_approval', 'failed')
         AND event_id IN (SELECT id FROM tal_events WHERE source_id = ?)`,
      shortReason,
      shortReason,
      now(),
      sourceId,
    );
    return { count: changes, eventIds: affected.map((a) => a.event_id) };
  }

  /**
   * Cancels unfinished/retryable actions and approvals (`pending`, `running`, `awaiting_approval`, AND `failed`)
   * for a disabled, deleted, or materially edited rule. Preserves completed `succeeded` runs and retains prior
   * failure details when cancelling failed runs. Returns affected event IDs for reconciliation.
   */
  cancelUnfinishedForRule(
    ruleId: string,
    reason: string,
    opts: { belowVersion?: number } = {},
  ): { count: number; eventIds: string[] } {
    const versionClause = opts.belowVersion !== undefined ? ` AND rule_version < ?` : "";
    const params: unknown[] = opts.belowVersion !== undefined ? [ruleId, opts.belowVersion] : [ruleId];
    const affected = this.db.all<{ event_id: string }>(
      `SELECT DISTINCT event_id FROM tal_event_action_runs
       WHERE rule_id = ? AND is_imported = 0 AND status IN ('pending', 'running', 'awaiting_approval', 'failed')${versionClause}`,
      ...params,
    );
    if (affected.length === 0) return { count: 0, eventIds: [] };
    const shortReason = reason.slice(0, 500);
    const { changes } = this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'cancelled',
           error = CASE WHEN status = 'failed' AND error IS NOT NULL THEN substr(error || ' (Revoked: ' || ? || ')', 1, 1000) ELSE ? END,
           finished_at = ?
       WHERE rule_id = ? AND is_imported = 0 AND status IN ('pending', 'running', 'awaiting_approval', 'failed')${versionClause}`,
      shortReason,
      shortReason,
      now(),
      ...params,
    );
    return { count: changes, eventIds: affected.map((a) => a.event_id) };
  }

  /**
   * Marks any remaining unexecuted planned runs for an event as terminal `skipped` once an
   * `ignore_event` action terminates execution, so terminal events never retain pending actions.
   */
  skipRemainingAfterIgnore(eventId: string, ignoreRunId: string, reason = "Skipped because an earlier ignore_event action stopped execution."): number {
    return this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'skipped', error = ?, finished_at = ?
       WHERE event_id = ? AND id != ? AND is_imported = 0 AND status = 'pending'`,
      reason.slice(0, 500),
      now(),
      eventId,
      ignoreRunId,
    ).changes;
  }

  /** Cancels expired awaiting_approval runs and returns affected event IDs. */
  expireStaleApprovals(nowIso = now()): { count: number; eventIds: string[] } {
    const affected = this.db.all<{ event_id: string }>(
      `SELECT DISTINCT event_id FROM tal_event_action_runs
       WHERE status = 'awaiting_approval' AND is_imported = 0 AND approval_expires_at IS NOT NULL AND approval_expires_at <= ?`,
      nowIso,
    );
    if (affected.length === 0) return { count: 0, eventIds: [] };
    const { changes } = this.db.run(
      `UPDATE tal_event_action_runs
       SET status = 'cancelled', error = 'Approval expired before owner confirmation.', finished_at = ?
       WHERE status = 'awaiting_approval' AND is_imported = 0 AND approval_expires_at IS NOT NULL AND approval_expires_at <= ?`,
      nowIso,
      nowIso,
    );
    return { count: changes, eventIds: affected.map((a) => a.event_id) };
  }

  /** Lists live action runs left in `running` state (for interrupted-execution recovery on startup). */
  listInterruptedRunning(): EventActionRunInternal[] {
    return this.db
      .all<EventActionRunRow>(`SELECT * FROM tal_event_action_runs WHERE status = 'running' AND is_imported = 0`)
      .map(toActionRunInternal);
  }
}
