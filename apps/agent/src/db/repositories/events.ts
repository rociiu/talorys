import {
  EVENT_LIMITS,
  type EventActionType,
  type EventAiClassification,
  type EventMatchedRule,
  type EventSourceType,
  type EventStatus,
  type EventSummary,
  type TalorysEvent,
} from "@talorys/shared";
import { type Database, likePattern, newId, now } from "../database";
import { NotFoundError } from "../../api/errors";

export interface EventRow {
  id: string;
  source_id: string;
  source_name: string;
  source_type: EventSourceType;
  event_type: string;
  external_id: string;
  title: string;
  description: string;
  payload: string;
  occurred_at: string | null;
  received_at: string;
  processed_at: string | null;
  status: EventStatus;
  attempts: number;
  next_attempt_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_error: string | null;
  scheduling_state: "needed" | "scheduled" | "not_needed";
  last_schedule_error: string | null;
  source_auth_revision: number;
  plan_created_at: string | null;
  plan_warning: string | null;
  ai_classification: string | null;
  matched_rule_ids: string;
  is_test: number;
  is_imported: number;
}

type EventSummaryRow = Omit<EventRow, "payload"> & {
  action_total: number;
  action_succeeded: number;
  action_failed: number;
  action_awaiting: number;
  action_cancelled: number;
  action_types_csv: string | null;
};

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toEvent(row: EventRow): TalorysEvent {
  return {
    id: row.id,
    source_id: row.source_id,
    source_name: row.source_name,
    source_type: row.source_type,
    event_type: row.event_type,
    external_id: row.external_id,
    title: row.title,
    description: row.description,
    payload: parseJson<Record<string, unknown>>(row.payload, {}),
    occurred_at: row.occurred_at,
    received_at: row.received_at,
    processed_at: row.processed_at,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.next_attempt_at,
    last_error: row.last_error,
    scheduling_state: row.scheduling_state ?? "not_needed",
    last_schedule_error: row.last_schedule_error ?? null,
    source_auth_revision: row.source_auth_revision ?? 0,
    plan_created_at: row.plan_created_at ?? null,
    plan_warning: row.plan_warning ?? null,
    ai_classification: parseJson<EventAiClassification | null>(row.ai_classification, null),
    matched_rules: parseJson<EventMatchedRule[]>(row.matched_rule_ids, []),
    is_test: row.is_test === 1,
    is_imported: row.is_imported === 1,
  };
}

function toSummary(row: EventSummaryRow): EventSummary {
  const types = row.action_types_csv
    ? ([...new Set(row.action_types_csv.split(",").filter(Boolean))] as EventActionType[])
    : [];
  return {
    id: row.id,
    source_id: row.source_id,
    source_name: row.source_name,
    source_type: row.source_type,
    event_type: row.event_type,
    external_id: row.external_id,
    title: row.title,
    description: row.description,
    occurred_at: row.occurred_at,
    received_at: row.received_at,
    processed_at: row.processed_at,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.next_attempt_at,
    last_error: row.last_error,
    scheduling_state: row.scheduling_state ?? "not_needed",
    last_schedule_error: row.last_schedule_error ?? null,
    source_auth_revision: row.source_auth_revision ?? 0,
    plan_created_at: row.plan_created_at ?? null,
    plan_warning: row.plan_warning ?? null,
    ai_classification: parseJson<EventAiClassification | null>(row.ai_classification, null),
    matched_rules: parseJson<EventMatchedRule[]>(row.matched_rule_ids, []),
    action_summary: {
      total: row.action_total ?? 0,
      succeeded: row.action_succeeded ?? 0,
      failed: row.action_failed ?? 0,
      awaiting_approval: row.action_awaiting ?? 0,
      cancelled: row.action_cancelled ?? 0,
      types,
    },
    is_test: row.is_test === 1,
    is_imported: row.is_imported === 1,
  };
}

export interface EventListFilter {
  source_id?: string;
  event_type?: string;
  status?: EventStatus | "all";
  q?: string;
  limit?: number;
  offset?: number;
}

export interface EventDedupRecord {
  source_id: string;
  external_id: string;
  event_id: string;
  expires_at: string;
  created_at: string;
}

export class EventRepository {
  constructor(private readonly db: Database) {}

  getRow(id: string): EventRow | null {
    return this.db.one<EventRow>(`SELECT * FROM tal_events WHERE id = ?`, id);
  }

  get(id: string): TalorysEvent | null {
    const row = this.getRow(id);
    return row ? toEvent(row) : null;
  }

  require(id: string): TalorysEvent {
    const ev = this.get(id);
    if (!ev) throw new NotFoundError("Event not found.");
    return ev;
  }

  findByExternalId(sourceId: string, externalId: string): EventRow | null {
    return this.db.one<EventRow>(
      `SELECT * FROM tal_events WHERE source_id = ? AND external_id = ? AND is_imported = 0`,
      sourceId,
      externalId,
    );
  }

  /** Checks bounded deduplication tombstones (preserves dedup window even after event history deletion). */
  findActiveDedup(sourceId: string, externalId: string, nowIso = now()): EventDedupRecord | null {
    return this.db.one<EventDedupRecord>(
      `SELECT * FROM tal_event_dedup WHERE source_id = ? AND external_id = ? AND expires_at > ?`,
      sourceId,
      externalId,
      nowIso,
    );
  }

  /**
   * Atomically inserts an event and its deduplication tombstone on `(source_id, external_id)`.
   * Returns `{ event, duplicate: true }` if already ingested (live row or active dedup tombstone).
   */
  insertOrDedupe(input: {
    source_id: string;
    source_name: string;
    source_type: EventSourceType;
    event_type: string;
    external_id: string;
    title: string;
    description: string;
    payload: Record<string, unknown>;
    occurred_at: string | null;
    status?: EventStatus;
    source_auth_revision?: number;
    is_test?: boolean;
    retention_days?: number;
  }): { event: TalorysEvent; duplicate: boolean } {
    const id = newId();
    const receivedAt = now();
    const status = input.status ?? "pending";
    const schedulingState = status === "pending" ? "needed" : "not_needed";
    const processedAt = status === "ignored" ? receivedAt : null;

    const { changes } = this.db.run(
      `INSERT INTO tal_events (
        id, source_id, source_name, source_type, event_type, external_id,
        title, description, payload, occurred_at, received_at, processed_at,
        status, attempts, scheduling_state, source_auth_revision, is_test, is_imported
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0)
      ON CONFLICT(source_id, external_id) WHERE is_imported = 0 DO NOTHING`,
      id,
      input.source_id,
      input.source_name,
      input.source_type,
      input.event_type,
      input.external_id,
      input.title,
      input.description,
      JSON.stringify(input.payload),
      input.occurred_at,
      receivedAt,
      processedAt,
      status,
      schedulingState,
      input.source_auth_revision ?? 0,
      input.is_test ? 1 : 0,
    );
    if (changes === 0) {
      const existing = this.findByExternalId(input.source_id, input.external_id);
      if (existing) return { event: toEvent(existing), duplicate: true };
    }

    const dedupDays = Math.max(EVENT_LIMITS.minRetentionDays, Math.min(EVENT_LIMITS.maxRetentionDays, input.retention_days ?? EVENT_LIMITS.dedupRetentionDays));
    const expiresAt = new Date(Date.parse(receivedAt) + dedupDays * 86_400_000).toISOString();
    this.db.run(
      `INSERT INTO tal_event_dedup (source_id, external_id, event_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id, external_id) DO UPDATE SET event_id = excluded.event_id, expires_at = excluded.expires_at`,
      input.source_id,
      input.external_id,
      id,
      expiresAt,
      receivedAt,
    );
    return { event: this.require(id), duplicate: false };
  }

  /** Lists paginated event summaries without loading full payload columns. */
  list(filter: EventListFilter = {}): { events: EventSummary[]; total: number; has_more: boolean } {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.source_id) {
      where.push(`e.source_id = ?`);
      params.push(filter.source_id);
    }
    if (filter.event_type) {
      where.push(`e.event_type = ?`);
      params.push(filter.event_type);
    }
    if (filter.status && filter.status !== "all") {
      where.push(`e.status = ?`);
      params.push(filter.status);
    }
    if (filter.q) {
      where.push(`(e.title LIKE ? ESCAPE '\\' OR e.description LIKE ? ESCAPE '\\' OR e.event_type LIKE ? ESCAPE '\\' OR e.source_name LIKE ? ESCAPE '\\')`);
      const p = likePattern(filter.q);
      params.push(p, p, p, p);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = filter.limit ?? 25;
    const offset = filter.offset ?? 0;

    const total = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_events e ${whereSql}`, ...params)?.n ?? 0;
    const rows = this.db.all<EventSummaryRow>(
      `SELECT
        e.id, e.source_id, e.source_name, e.source_type, e.event_type, e.external_id,
        e.title, e.description, e.occurred_at, e.received_at, e.processed_at,
        e.status, e.attempts, e.next_attempt_at, e.lease_owner, e.lease_expires_at,
        e.last_error, e.scheduling_state, e.last_schedule_error, e.source_auth_revision, e.plan_created_at, e.plan_warning,
        e.ai_classification, e.matched_rule_ids, e.is_test, e.is_imported,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id) AS action_total,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'succeeded') AS action_succeeded,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'failed') AS action_failed,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'awaiting_approval') AS action_awaiting,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'cancelled') AS action_cancelled,
        (SELECT group_concat(r.action_type) FROM tal_event_action_runs r WHERE r.event_id = e.id) AS action_types_csv
       FROM tal_events e
       ${whereSql}
       ORDER BY e.received_at DESC, e.id DESC
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    );
    return {
      events: rows.map(toSummary),
      total,
      has_more: offset + rows.length < total,
    };
  }

  countPending(): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_events WHERE status IN ('pending', 'processing', 'retry_scheduled') AND is_imported = 0`,
      )?.n ?? 0
    );
  }

  countByStatus(status: EventStatus): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_events WHERE status = ?`, status)?.n ?? 0;
  }

  countTotal(): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_events`)?.n ?? 0;
  }

  /**
   * Atomically claims ONE due pending/retry_scheduled event with a unique per-claim fencing token.
   * Claiming one event at a time ensures an exception never strands other events in the batch.
   */
  claimNextDue(claimToken: string, leaseMs: number, at = new Date()): TalorysEvent | null {
    const nowIso = at.toISOString();
    const leaseExpires = new Date(at.getTime() + leaseMs).toISOString();
    return this.db.transaction(() => {
      const candidate = this.db.one<{ id: string }>(
        `SELECT id FROM tal_events
         WHERE is_imported = 0
           AND (
             status = 'pending'
             OR (status = 'retry_scheduled' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
           )
         ORDER BY received_at ASC, id ASC
         LIMIT 1`,
        nowIso,
      );
      if (!candidate) return null;
      const { changes } = this.db.run(
        `UPDATE tal_events
         SET status = 'processing', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
             scheduling_state = 'not_needed', last_schedule_error = NULL
         WHERE id = ? AND is_imported = 0 AND status IN ('pending', 'retry_scheduled')`,
        claimToken,
        leaseExpires,
        candidate.id,
      );
      if (changes === 0) return null;
      const row = this.getRow(candidate.id);
      return row ? toEvent(row) : null;
    });
  }

  /**
   * Releases processing leases that have expired (or all leftover processing rows on startup when
   * `activeClaims` is empty). Bounded by `maxProcessingAttempts` so repeated crashes fail cleanly.
   */
  releaseExpiredLeases(activeClaims: ReadonlySet<string>, opts: { startup?: boolean; at?: Date } = {}): number {
    const at = opts.at ?? new Date();
    const nowIso = at.toISOString();
    const rows = opts.startup
      ? this.db.all<{ id: string; lease_owner: string | null; attempts: number }>(
          `SELECT id, lease_owner, attempts FROM tal_events WHERE status = 'processing' AND is_imported = 0`,
        )
      : this.db.all<{ id: string; lease_owner: string | null; attempts: number }>(
          `SELECT id, lease_owner, attempts FROM tal_events
           WHERE status = 'processing' AND is_imported = 0 AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
          nowIso,
        );

    let recovered = 0;
    for (const r of rows) {
      if (r.lease_owner && activeClaims.has(r.lease_owner)) continue;
      if (r.attempts >= EVENT_LIMITS.maxProcessingAttempts) {
        const { changes } = this.db.run(
          `UPDATE tal_events
           SET status = 'failed', processed_at = ?, next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
               scheduling_state = 'not_needed',
               last_error = coalesce(last_error, 'Processing was interrupted and exceeded maximum attempts.')
           WHERE id = ? AND status = 'processing' AND coalesce(lease_owner, '') = ?`,
          nowIso,
          r.id,
          r.lease_owner ?? "",
        );
        if (changes > 0) recovered++;
      } else {
        const { changes } = this.db.run(
          `UPDATE tal_events
           SET status = 'retry_scheduled', next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
               scheduling_state = 'needed',
               last_error = coalesce(last_error, 'Processing lease expired; scheduled for recovery.')
           WHERE id = ? AND status = 'processing' AND coalesce(lease_owner, '') = ?`,
          nowIso,
          r.id,
          r.lease_owner ?? "",
        );
        if (changes > 0) recovered++;
      }
    }
    return recovered;
  }

  /**
   * Earliest timestamp at which any pending, retry_scheduled, unscheduled, or leased processing
   * event needs a dispatcher wakeup.
   */
  nextDueAt(): string | null {
    const nowIso = now();
    const pendingOrNeeded = this.db.one<{ x: number }>(
      `SELECT 1 AS x FROM tal_events
       WHERE is_imported = 0
         AND (status = 'pending' OR (status IN ('pending', 'retry_scheduled') AND scheduling_state = 'needed' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)))
       LIMIT 1`,
      nowIso,
    );
    if (pendingOrNeeded) return nowIso;

    const retryDue = this.db.one<{ t: string | null }>(
      `SELECT min(coalesce(next_attempt_at, received_at)) AS t FROM tal_events WHERE status = 'retry_scheduled' AND is_imported = 0`,
    )?.t ?? null;

    const leaseDue = this.db.one<{ t: string | null }>(
      `SELECT min(coalesce(lease_expires_at, received_at)) AS t FROM tal_events WHERE status = 'processing' AND is_imported = 0`,
    )?.t ?? null;

    if (retryDue && leaseDue) return retryDue < leaseDue ? retryDue : leaseDue;
    return retryDue ?? leaseDue;
  }

  /** Marks scheduling succeeded for an event (or all due `needed` events). */
  markScheduled(eventId?: string): void {
    if (eventId) {
      this.db.run(
        `UPDATE tal_events SET scheduling_state = 'scheduled', last_schedule_error = NULL
         WHERE id = ? AND status IN ('pending', 'retry_scheduled')`,
        eventId,
      );
    } else {
      this.db.run(
        `UPDATE tal_events SET scheduling_state = 'scheduled', last_schedule_error = NULL
         WHERE scheduling_state = 'needed' AND status IN ('pending', 'retry_scheduled')`,
      );
    }
  }

  /** Persists a scheduling failure so it is observable and recoverable on retry or startup. */
  markScheduleFailed(eventId: string, error: string): void {
    this.db.run(
      `UPDATE tal_events SET scheduling_state = 'needed', last_schedule_error = ?
       WHERE id = ? AND status IN ('pending', 'retry_scheduled')`,
      error.slice(0, 500),
      eventId,
    );
  }

  /** Marks that the event's stable execution plan has been persisted to `tal_event_action_runs` (fenced and once-only). */
  markPlanCreated(
    id: string,
    matchedRules: EventMatchedRule[],
    expectedLeaseOwner: string,
    planWarning: string | null = null,
  ): boolean {
    return (
      this.db.run(
        `UPDATE tal_events SET plan_created_at = ?, matched_rule_ids = ?, plan_warning = ?
         WHERE id = ? AND status = 'processing' AND lease_owner = ? AND plan_created_at IS NULL AND is_imported = 0`,
        now(),
        JSON.stringify(matchedRules),
        planWarning ? planWarning.slice(0, 500) : null,
        id,
        expectedLeaseOwner,
      ).changes > 0
    );
  }

  /**
   * Conditional state update fenced by `expectedLeaseOwner` when invoked from dispatcher processing,
   * preventing stale callbacks from overwriting cancelled or re-claimed events.
   */
  updateProcessingOutcome(
    id: string,
    patch: {
      status: EventStatus;
      processed_at?: string | null;
      next_attempt_at?: string | null;
      last_error?: string | null;
      matched_rules?: EventMatchedRule[];
      ai_classification?: EventAiClassification | null;
      scheduling_state?: "needed" | "scheduled" | "not_needed";
    },
    expectedLeaseOwner?: string,
  ): boolean {
    const row = this.getRow(id);
    if (!row) return false;
    const sched = patch.scheduling_state ?? (patch.status === "pending" || patch.status === "retry_scheduled" ? "needed" : "not_needed");
    if (expectedLeaseOwner !== undefined) {
      return (
        this.db.run(
          `UPDATE tal_events SET
            status = ?,
            processed_at = ?,
            next_attempt_at = ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            last_error = ?,
            scheduling_state = ?,
            matched_rule_ids = ?,
            ai_classification = ?
           WHERE id = ? AND status = 'processing' AND lease_owner = ?`,
          patch.status,
          patch.processed_at !== undefined ? patch.processed_at : row.processed_at,
          patch.next_attempt_at !== undefined ? patch.next_attempt_at : null,
          patch.last_error !== undefined ? (patch.last_error ? patch.last_error.slice(0, 1000) : null) : row.last_error,
          sched,
          patch.matched_rules !== undefined ? JSON.stringify(patch.matched_rules) : row.matched_rule_ids,
          patch.ai_classification !== undefined ? (patch.ai_classification ? JSON.stringify(patch.ai_classification) : null) : row.ai_classification,
          id,
          expectedLeaseOwner,
        ).changes > 0
      );
    }
    return (
      this.db.run(
        `UPDATE tal_events SET
          status = ?,
          processed_at = ?,
          next_attempt_at = ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error = ?,
          scheduling_state = ?,
          matched_rule_ids = ?,
          ai_classification = ?
         WHERE id = ?`,
        patch.status,
        patch.processed_at !== undefined ? patch.processed_at : row.processed_at,
        patch.next_attempt_at !== undefined ? patch.next_attempt_at : null,
        patch.last_error !== undefined ? (patch.last_error ? patch.last_error.slice(0, 1000) : null) : row.last_error,
        sched,
        patch.matched_rules !== undefined ? JSON.stringify(patch.matched_rules) : row.matched_rule_ids,
        patch.ai_classification !== undefined ? (patch.ai_classification ? JSON.stringify(patch.ai_classification) : null) : row.ai_classification,
        id,
      ).changes > 0
    );
  }

  /** Reconciles an event's status from its action runs without overwriting active processing leases. */
  reconcileNonProcessingStatus(id: string, status: EventStatus, lastError: string | null): boolean {
    const processedAt = status === "pending" || status === "retry_scheduled" || status === "processing" ? null : now();
    return (
      this.db.run(
        `UPDATE tal_events
         SET status = ?, processed_at = coalesce(?, processed_at), last_error = ?,
             scheduling_state = CASE WHEN ? IN ('pending','retry_scheduled') THEN 'needed' ELSE 'not_needed' END
         WHERE id = ? AND status != 'processing' AND is_imported = 0`,
        status,
        processedAt,
        lastError ? lastError.slice(0, 1000) : null,
        status,
        id,
      ).changes > 0
    );
  }

  saveClassification(id: string, classification: EventAiClassification, expectedLeaseOwner?: string): boolean {
    if (expectedLeaseOwner) {
      return (
        this.db.run(
          `UPDATE tal_events SET ai_classification = ? WHERE id = ? AND status = 'processing' AND lease_owner = ?`,
          JSON.stringify(classification),
          id,
          expectedLeaseOwner,
        ).changes > 0
      );
    }
    return this.db.run(`UPDATE tal_events SET ai_classification = ? WHERE id = ?`, JSON.stringify(classification), id).changes > 0;
  }

  /** Cancels all unprocessed (pending/retry_scheduled/processing) events for a disabled or deleted source. */
  cancelUnprocessedForSource(sourceId: string, reason: string): number {
    return this.db.run(
      `UPDATE tal_events
       SET status = 'cancelled', processed_at = ?, next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
           scheduling_state = 'not_needed', last_error = ?
       WHERE source_id = ? AND status IN ('pending', 'retry_scheduled', 'processing') AND is_imported = 0`,
      now(),
      reason.slice(0, 500),
      sourceId,
    ).changes;
  }

  /** Re-queues an eligible failed/partially_failed/cancelled event for manual retry (never imported events). */
  scheduleManualRetry(id: string): TalorysEvent {
    const row = this.getRow(id);
    if (!row) throw new NotFoundError("Event not found.");
    this.db.run(
      `UPDATE tal_events
       SET status = 'pending', next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
           scheduling_state = 'needed', last_error = NULL, last_schedule_error = NULL, processed_at = NULL
       WHERE id = ? AND is_imported = 0`,
      id,
    );
    return this.require(id);
  }

  delete(id: string): void {
    this.require(id);
    this.db.run(`DELETE FROM tal_events WHERE id = ?`, id);
  }

  deleteByFilter(opts: { source_id?: string; status?: EventStatus; before?: string } = {}): number {
    const where: string[] = [`status != 'processing'`];
    const params: unknown[] = [];
    if (opts.source_id) {
      where.push(`source_id = ?`);
      params.push(opts.source_id);
    }
    if (opts.status) {
      where.push(`status = ?`);
      params.push(opts.status);
    } else {
      where.push(`status NOT IN ('pending', 'processing', 'retry_scheduled')`);
    }
    if (opts.before) {
      where.push(`received_at < ?`);
      params.push(opts.before);
    }
    return this.db.run(`DELETE FROM tal_events WHERE ${where.join(" AND ")}`, ...params).changes;
  }

  distinctEventTypes(limit = 50): string[] {
    return this.db
      .all<{ event_type: string }>(`SELECT DISTINCT event_type FROM tal_events ORDER BY event_type ASC LIMIT ?`, limit)
      .map((r) => r.event_type);
  }
}
