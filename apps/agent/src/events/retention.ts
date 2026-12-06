import { EVENT_LIMITS } from "@talorys/shared";
import type { Database } from "../db/database";
import type { EventActionRunRepository } from "../db/repositories/event-action-runs";
import type { EventSourceRepository } from "../db/repositories/event-sources";

export interface RetentionReport {
  deleted_by_age: number;
  deleted_by_count: number;
  deleted_by_size: number;
  expired_approvals: number;
  expired_approval_event_ids: string[];
  pruned_dedup: number;
  pruned_daily_counts: number;
}

const MAX_DELETE_BATCH = 500;

/**
 * Bounded automatic cleanup for retained event history, dedup tombstones, stale approvals,
 * and daily counters.
 * - Uses UTF-8 byte lengths (`length(cast(payload AS BLOB))`) rather than character counts
 * - Never deletes actively `processing` events
 * - Never deletes tasks, notes, memories, or notifications previously created from events
 * - Bounds work per invocation so cleanup never hits CPU limits
 */
export class EventRetentionService {
  constructor(
    private readonly db: Database,
    private readonly sources: EventSourceRepository,
    private readonly actionRuns: EventActionRunRepository,
  ) {}

  cleanup(nowDate = new Date()): RetentionReport {
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    // 1. Expire stale approvals past approval_expires_at so awaiting_approval events do not linger forever.
    const expired = this.actionRuns.expireStaleApprovals(nowIso);

    // 2. Per-source retention windows (never touch actively processing or pending/retry events).
    let deletedByAge = 0;
    const activeSources = this.sources.listRaw();
    const knownSourceIds = new Set<string>();
    for (const source of activeSources) {
      knownSourceIds.add(source.id);
      const days = Math.max(EVENT_LIMITS.minRetentionDays, Math.min(EVENT_LIMITS.maxRetentionDays, source.retention_days));
      const cutoff = new Date(nowMs - days * 86_400_000).toISOString();
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE id IN (
           SELECT id FROM tal_events
           WHERE source_id = ? AND received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled', 'awaiting_approval')
           LIMIT ?
         )`,
        source.id,
        cutoff,
        MAX_DELETE_BATCH,
      ).changes;
    }

    // 3. Default retention window for events belonging to deleted sources.
    const defaultCutoff = new Date(nowMs - EVENT_LIMITS.defaultRetentionDays * 86_400_000).toISOString();
    if (knownSourceIds.size > 0) {
      const placeholders = [...knownSourceIds].map(() => "?").join(", ");
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE id IN (
           SELECT id FROM tal_events
           WHERE source_id NOT IN (${placeholders}) AND received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled', 'awaiting_approval')
           LIMIT ?
         )`,
        ...knownSourceIds,
        defaultCutoff,
        MAX_DELETE_BATCH,
      ).changes;
    } else {
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE id IN (
           SELECT id FROM tal_events
           WHERE received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled', 'awaiting_approval')
           LIMIT ?
         )`,
        defaultCutoff,
        MAX_DELETE_BATCH,
      ).changes;
    }

    // 4. Hard maximum retained event count ceiling (bounded batch).
    let deletedByCount = 0;
    const total = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_events`)?.n ?? 0;
    if (total > EVENT_LIMITS.maxRetainedEvents) {
      const excess = Math.min(MAX_DELETE_BATCH, total - EVENT_LIMITS.maxRetainedEvents);
      deletedByCount = this.db.run(
        `DELETE FROM tal_events WHERE id IN (
           SELECT id FROM tal_events
           WHERE status NOT IN ('pending', 'processing', 'retry_scheduled')
           ORDER BY received_at ASC, id ASC
           LIMIT ?
         )`,
        excess,
      ).changes;
    }

    // 5. Total retained UTF-8 payload byte storage ceiling (protects Durable Object SQLite quota).
    let deletedBySize = 0;
    const totalBytes =
      this.db.one<{ b: number }>(`SELECT coalesce(sum(length(cast(payload AS BLOB))), 0) AS b FROM tal_events`)?.b ?? 0;
    if (totalBytes > EVENT_LIMITS.maxRetainedPayloadTotalBytes) {
      const batch = this.db.all<{ id: string; size: number }>(
        `SELECT id, length(cast(payload AS BLOB)) AS size FROM tal_events
         WHERE status NOT IN ('pending', 'processing', 'retry_scheduled')
         ORDER BY received_at ASC, id ASC
         LIMIT ?`,
        MAX_DELETE_BATCH,
      );
      let remaining = totalBytes;
      const toDelete: string[] = [];
      for (const row of batch) {
        if (remaining <= EVENT_LIMITS.maxRetainedPayloadTotalBytes) break;
        toDelete.push(row.id);
        remaining -= row.size;
      }
      if (toDelete.length > 0) {
        const placeholders = toDelete.map(() => "?").join(", ");
        deletedBySize = this.db.run(`DELETE FROM tal_events WHERE id IN (${placeholders})`, ...toDelete).changes;
      }
    }

    // 6. Prune expired deduplication tombstones in a bounded batch.
    const prunedDedup = this.db.run(
      `DELETE FROM tal_event_dedup WHERE rowid IN (SELECT rowid FROM tal_event_dedup WHERE expires_at <= ? LIMIT 1000)`,
      nowIso,
    ).changes;

    // 7. Prune daily counters older than 90 days.
    const countsCutoffDay = new Date(nowMs - 90 * 86_400_000).toISOString().slice(0, 10);
    const prunedDailyCounts = this.db.run(`DELETE FROM tal_event_daily_counts WHERE day < ?`, countsCutoffDay).changes;

    return {
      deleted_by_age: deletedByAge,
      deleted_by_count: deletedByCount,
      deleted_by_size: deletedBySize,
      expired_approvals: expired.count,
      expired_approval_event_ids: expired.eventIds,
      pruned_dedup: prunedDedup,
      pruned_daily_counts: prunedDailyCounts,
    };
  }
}
