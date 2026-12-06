import { EVENT_LIMITS } from "@talorys/shared";
import type { Database } from "../db/database";
import type { EventSourceRepository } from "../db/repositories/event-sources";

export interface RetentionReport {
  deleted_by_age: number;
  deleted_by_count: number;
  deleted_by_size: number;
  pruned_daily_counts: number;
}

/**
 * Bounded automatic cleanup for retained event history and daily counters.
 * Never deletes tasks, notes, memories, or notifications created from events.
 */
export class EventRetentionService {
  constructor(
    private readonly db: Database,
    private readonly sources: EventSourceRepository,
  ) {}

  cleanup(nowDate = new Date()): RetentionReport {
    let deletedByAge = 0;
    const nowMs = nowDate.getTime();

    // 1. Per-source retention windows.
    const activeSources = this.sources.listRaw();
    const knownSourceIds = new Set<string>();
    for (const source of activeSources) {
      knownSourceIds.add(source.id);
      const days = Math.max(EVENT_LIMITS.minRetentionDays, Math.min(EVENT_LIMITS.maxRetentionDays, source.retention_days));
      const cutoff = new Date(nowMs - days * 86_400_000).toISOString();
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE source_id = ? AND received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled')`,
        source.id,
        cutoff,
      ).changes;
    }

    // 2. Default retention window for events belonging to deleted sources.
    const defaultCutoff = new Date(nowMs - EVENT_LIMITS.defaultRetentionDays * 86_400_000).toISOString();
    if (knownSourceIds.size > 0) {
      const placeholders = [...knownSourceIds].map(() => "?").join(", ");
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE source_id NOT IN (${placeholders}) AND received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled')`,
        ...knownSourceIds,
        defaultCutoff,
      ).changes;
    } else {
      deletedByAge += this.db.run(
        `DELETE FROM tal_events WHERE received_at < ? AND status NOT IN ('pending', 'processing', 'retry_scheduled')`,
        defaultCutoff,
      ).changes;
    }

    // 3. Hard maximum retained event count ceiling.
    let deletedByCount = 0;
    const total = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_events`)?.n ?? 0;
    if (total > EVENT_LIMITS.maxRetainedEvents) {
      const excess = total - EVENT_LIMITS.maxRetainedEvents;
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

    // 4. Total retained payload storage ceiling (protects Durable Object SQLite quota).
    let deletedBySize = 0;
    const totalBytes = this.db.one<{ b: number }>(`SELECT coalesce(sum(length(payload)), 0) AS b FROM tal_events`)?.b ?? 0;
    if (totalBytes > EVENT_LIMITS.maxRetainedPayloadTotalBytes) {
      // Drop oldest terminal events in a bounded batch until under ceiling.
      const batch = this.db.all<{ id: string; size: number }>(
        `SELECT id, length(payload) AS size FROM tal_events
         WHERE status NOT IN ('pending', 'processing', 'retry_scheduled')
         ORDER BY received_at ASC, id ASC
         LIMIT 500`,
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

    // 5. Prune daily counters older than 90 days.
    const countsCutoffDay = new Date(nowMs - 90 * 86_400_000).toISOString().slice(0, 10);
    const prunedDailyCounts = this.db.run(`DELETE FROM tal_event_daily_counts WHERE day < ?`, countsCutoffDay).changes;

    return {
      deleted_by_age: deletedByAge,
      deleted_by_count: deletedByCount,
      deleted_by_size: deletedBySize,
      pruned_daily_counts: prunedDailyCounts,
    };
  }
}
