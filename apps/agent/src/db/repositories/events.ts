import type {
  EventActionType,
  EventAiClassification,
  EventMatchedRule,
  EventSourceType,
  EventStatus,
  EventSummary,
  TalorysEvent,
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
    ai_classification: parseJson<EventAiClassification | null>(row.ai_classification, null),
    matched_rules: parseJson<EventMatchedRule[]>(row.matched_rule_ids, []),
    action_summary: {
      total: row.action_total ?? 0,
      succeeded: row.action_succeeded ?? 0,
      failed: row.action_failed ?? 0,
      awaiting_approval: row.action_awaiting ?? 0,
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
      `SELECT * FROM tal_events WHERE source_id = ? AND external_id = ?`,
      sourceId,
      externalId,
    );
  }

  /**
   * Atomically inserts an event, deduplicating on (source_id, external_id).
   * Returns `{ event, duplicate: true }` if the event was already ingested.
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
    is_test?: boolean;
  }): { event: TalorysEvent; duplicate: boolean } {
    const id = newId();
    const receivedAt = now();
    const status = input.status ?? "pending";
    const processedAt = status === "ignored" ? receivedAt : null;
    const { changes } = this.db.run(
      `INSERT INTO tal_events (
        id, source_id, source_name, source_type, event_type, external_id,
        title, description, payload, occurred_at, received_at, processed_at,
        status, attempts, is_test, is_imported
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0)
      ON CONFLICT(source_id, external_id) DO NOTHING`,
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
      input.is_test ? 1 : 0,
    );
    if (changes === 0) {
      const existing = this.findByExternalId(input.source_id, input.external_id);
      if (existing) return { event: toEvent(existing), duplicate: true };
    }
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
        e.last_error, e.ai_classification, e.matched_rule_ids, e.is_test, e.is_imported,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id) AS action_total,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'succeeded') AS action_succeeded,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'failed') AS action_failed,
        (SELECT count(*) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status = 'awaiting_approval') AS action_awaiting,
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

  /** Claims up to `limit` due pending/retry_scheduled events atomically with a bounded lease. */
  claimDueBatch(limit: number, leaseOwner: string, leaseMs: number, at = new Date()): TalorysEvent[] {
    const nowIso = at.toISOString();
    const leaseExpires = new Date(at.getTime() + leaseMs).toISOString();
    return this.db.transaction(() => {
      const candidates = this.db.all<{ id: string }>(
        `SELECT id FROM tal_events
         WHERE is_imported = 0
           AND (
             status = 'pending'
             OR (status = 'retry_scheduled' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
           )
         ORDER BY received_at ASC, id ASC
         LIMIT ?`,
        nowIso,
        limit,
      );
      const claimed: TalorysEvent[] = [];
      for (const c of candidates) {
        const { changes } = this.db.run(
          `UPDATE tal_events
           SET status = 'processing', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1
           WHERE id = ? AND is_imported = 0 AND status IN ('pending', 'retry_scheduled')`,
          leaseOwner,
          leaseExpires,
          c.id,
        );
        if (changes > 0) {
          const row = this.getRow(c.id);
          if (row) claimed.push(toEvent(row));
        }
      }
      return claimed;
    });
  }

  /** Releases processing leases that expired or belong to a prior instance after restart. */
  releaseExpiredLeases(activeLeaseOwner: string | null, at = new Date()): number {
    const nowIso = at.toISOString();
    if (activeLeaseOwner) {
      return this.db.run(
        `UPDATE tal_events
         SET status = 'retry_scheduled', next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
             last_error = coalesce(last_error, 'Processing lease expired; scheduled for recovery.')
         WHERE status = 'processing' AND is_imported = 0 AND (lease_expires_at IS NULL OR lease_expires_at <= ?) AND (lease_owner IS NULL OR lease_owner != ?)`,
        nowIso,
        nowIso,
        activeLeaseOwner,
      ).changes;
    }
    return this.db.run(
      `UPDATE tal_events
       SET status = 'retry_scheduled', next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
           last_error = coalesce(last_error, 'Interrupted before finishing; scheduled for recovery.')
       WHERE status = 'processing' AND is_imported = 0`,
      nowIso,
    ).changes;
  }

  /** Earliest timestamp at which any pending or retry_scheduled event needs the dispatcher. */
  nextDueAt(): string | null {
    const pending = this.db.one<{ t: string | null }>(
      `SELECT min(received_at) AS t FROM tal_events WHERE status = 'pending' AND is_imported = 0`,
    )?.t;
    if (pending) return now();
    return (
      this.db.one<{ t: string | null }>(
        `SELECT min(coalesce(next_attempt_at, received_at)) AS t FROM tal_events WHERE status = 'retry_scheduled' AND is_imported = 0`,
      )?.t ?? null
    );
  }

  updateProcessingOutcome(
    id: string,
    patch: {
      status: EventStatus;
      processed_at?: string | null;
      next_attempt_at?: string | null;
      last_error?: string | null;
      matched_rules?: EventMatchedRule[];
      ai_classification?: EventAiClassification | null;
    },
  ): void {
    const row = this.getRow(id);
    if (!row) return;
    this.db.run(
      `UPDATE tal_events SET
        status = ?,
        processed_at = ?,
        next_attempt_at = ?,
        lease_owner = NULL,
        lease_expires_at = NULL,
        last_error = ?,
        matched_rule_ids = ?,
        ai_classification = ?
       WHERE id = ?`,
      patch.status,
      patch.processed_at !== undefined ? patch.processed_at : row.processed_at,
      patch.next_attempt_at !== undefined ? patch.next_attempt_at : null,
      patch.last_error !== undefined ? (patch.last_error ? patch.last_error.slice(0, 1000) : null) : row.last_error,
      patch.matched_rules !== undefined ? JSON.stringify(patch.matched_rules) : row.matched_rule_ids,
      patch.ai_classification !== undefined ? (patch.ai_classification ? JSON.stringify(patch.ai_classification) : null) : row.ai_classification,
      id,
    );
  }

  saveClassification(id: string, classification: EventAiClassification): void {
    this.db.run(`UPDATE tal_events SET ai_classification = ? WHERE id = ?`, JSON.stringify(classification), id);
  }

  /** Cancels all unprocessed events for a disabled or deleted source. */
  cancelUnprocessedForSource(sourceId: string, reason: string): number {
    return this.db.run(
      `UPDATE tal_events
       SET status = 'cancelled', processed_at = ?, next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL, last_error = ?
       WHERE source_id = ? AND status IN ('pending', 'retry_scheduled') AND is_imported = 0`,
      now(),
      reason.slice(0, 500),
      sourceId,
    ).changes;
  }

  /** Re-queues an eligible failed or cancelled event for manual retry (never imported events). */
  scheduleManualRetry(id: string): TalorysEvent {
    const row = this.getRow(id);
    if (!row) throw new NotFoundError("Event not found.");
    this.db.run(
      `UPDATE tal_events
       SET status = 'pending', next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
           last_error = NULL, processed_at = NULL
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
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.source_id) {
      where.push(`source_id = ?`);
      params.push(opts.source_id);
    }
    if (opts.status) {
      where.push(`status = ?`);
      params.push(opts.status);
    }
    if (opts.before) {
      where.push(`received_at < ?`);
      params.push(opts.before);
    }
    const sql = where.length ? `DELETE FROM tal_events WHERE ${where.join(" AND ")}` : `DELETE FROM tal_events WHERE status NOT IN ('pending', 'processing')`;
    return this.db.run(sql, ...params).changes;
  }

  distinctEventTypes(limit = 50): string[] {
    return this.db
      .all<{ event_type: string }>(`SELECT DISTINCT event_type FROM tal_events ORDER BY event_type ASC LIMIT ?`, limit)
      .map((r) => r.event_type);
  }
}
