import { EVENT_LIMITS, type EventMatchedRule, type TalorysEvent } from "@talorys/shared";
import type { Database } from "../db/database";
import type { NotificationRepository } from "../db/repositories/automations";
import type { EventActionRunRepository } from "../db/repositories/event-action-runs";
import type { EventRuleRepository } from "../db/repositories/event-rules";
import type { EventSourceRepository } from "../db/repositories/event-sources";
import type { EventRepository } from "../db/repositories/events";
import type { SettingsService } from "../services/settings";
import { type ActivityLog, UsageService } from "../services/usage";
import type { EventActionExecutor } from "./actions";
import type { EventClassifier } from "./classifier";
import { isEventTypeAllowed, matchesEventTypePattern } from "./normalization";
import type { EventRetentionService } from "./retention";
import { matchRule } from "./rules";
import { computeAggregateEventStatus } from "./state";

/**
 * Bridge to the Agents SDK scheduler (Durable Object alarms), coalesced to a single
 * pending schedule so webhook bursts never create scheduling storms or interfere with
 * existing AutomationService schedules.
 */
export interface EventScheduler {
  schedule(at: Date): Promise<string>;
  cancel(scheduleId: string): Promise<void>;
  exists(scheduleId: string): Promise<boolean>;
}

const DISPATCHER_SCHEDULE_KEY = "events.dispatcher_schedule";
const RETENTION_LAST_RUN_KEY = "events.retention_last_run";
const RETENTION_INTERVAL_MS = 6 * 3600_000;
const FAILURE_NOTIFY_COOLDOWN_MS = 15 * 60_000;
const MAX_FAILURE_NOTIFICATIONS_PER_DAY = 5;
const MIN_SCHEDULE_DELAY_MS = 200;

interface StoredSchedule {
  id: string;
  at: number;
  generation: number;
}

export interface DispatcherDeps {
  db: Database;
  sources: EventSourceRepository;
  events: EventRepository;
  rules: EventRuleRepository;
  actionRuns: EventActionRunRepository;
  notifications: NotificationRepository;
  settings: SettingsService;
  activity: ActivityLog;
  executor: EventActionExecutor;
  classifier: EventClassifier;
  retention: EventRetentionService;
  scheduler: EventScheduler;
  onNotificationsChanged?: () => void;
}

export interface DispatchBatchResult {
  processed: number;
  completed: number;
  partially_failed: number;
  ignored: number;
  awaiting_approval: number;
  retried: number;
  failed: number;
  cancelled: number;
  remaining: boolean;
}

/** Internal sentinel thrown inside `db.transaction` to force a full SQLite rollback on fenced plan abort. */
class PlanAbortError extends Error {
  constructor(readonly status: TalorysEvent["status"]) {
    super("Execution plan aborted due to stale claim or revoked authorization.");
    this.name = "PlanAbortError";
  }
}

/**
 * Persistent, serialized, failure-isolated Durable Object event dispatcher.
 * - Claims and processes ONE event at a time with a unique per-claim fencing token
 * - Isolates unexpected exceptions per event so one bad event never strands the batch
 * - Persists a stable execution plan BEFORE any side effect; retries resume the plan
 *   without duplicating already-succeeded actions when rules change
 * - Serializes all schedule mutations through a promise-chain coordinator with durable
 *   generation metadata so concurrent scheduling and manual processing never orphan alarms
 */
export class EventDispatcher {
  private dispatching = false;
  /** Currently executing claim fencing tokens in this DO instance. */
  private readonly activeClaims = new Set<string>();
  /** Serializes all schedule read/create/replace/cancel operations to avoid races. */
  private scheduleChain: Promise<void> = Promise.resolve();
  /** Per-source timestamp of the last failure notification to prevent alert storms. */
  private readonly lastFailureNotifyAt = new Map<string, number>();
  /** Optional test hook for deterministic failure injection during event processing. */
  onBeforeProcessEvent?: (event: TalorysEvent) => Promise<void> | void;
  /** Optional test hook invoked inside `persistExecutionPlan` right before `markPlanCreated`. */
  onBeforeMarkPlanCreated?: (eventId: string) => void;

  constructor(private readonly deps: DispatcherDeps) {}

  /** Serializes a scheduling operation on the coordinator chain. */
  private enqueueScheduleOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.scheduleChain.then(op, op);
    this.scheduleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Ensures a single authoritative coalesced SDK schedule is armed for `at` or earlier.
   * Safe under concurrent calls: creates the replacement schedule BEFORE cancelling the old one,
   * preserving the earliest needed time and never losing a schedule if creation fails.
   */
  ensureScheduled(at = new Date(Date.now() + 500)): Promise<string> {
    return this.enqueueScheduleOp(async () => {
      const targetMs = Math.max(Date.now() + MIN_SCHEDULE_DELAY_MS, at.getTime());
      const stored = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
      if (stored) {
        const alive = await this.deps.scheduler.exists(stored.id).catch(() => false);
        if (alive && stored.at <= targetMs + 250) {
          return stored.id;
        }
        // Create replacement FIRST so a scheduling failure never drops the existing alarm.
        const newId = await this.deps.scheduler.schedule(new Date(targetMs));
        const nextGen = (stored.generation ?? 0) + 1;
        this.deps.settings.setJson(DISPATCHER_SCHEDULE_KEY, {
          id: newId,
          at: targetMs,
          generation: nextGen,
        } satisfies StoredSchedule);
        if (alive && stored.id !== newId) {
          await this.deps.scheduler.cancel(stored.id).catch(() => undefined);
        }
        return newId;
      }
      const newId = await this.deps.scheduler.schedule(new Date(targetMs));
      this.deps.settings.setJson(DISPATCHER_SCHEDULE_KEY, {
        id: newId,
        at: targetMs,
        generation: 1,
      } satisfies StoredSchedule);
      return newId;
    });
  }

  /** Reconciles the single coalesced schedule with `nextDueAt()` (cancels orphaned alarm if idle). */
  reconcileScheduling(firedScheduleId?: string): Promise<boolean> {
    return this.enqueueScheduleOp(async () => {
      const stored = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
      // Clear marker ONLY if it corresponds to the callback that just fired.
      if (firedScheduleId && stored?.id === firedScheduleId) {
        this.deps.settings.delete(DISPATCHER_SCHEDULE_KEY);
      }

      const nextDue = this.deps.events.nextDueAt();
      const current = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);

      if (!nextDue) {
        if (current) {
          await this.deps.scheduler.cancel(current.id).catch(() => undefined);
          this.deps.settings.delete(DISPATCHER_SCHEDULE_KEY);
        }
        return false;
      }

      const targetMs = Math.max(Date.now() + MIN_SCHEDULE_DELAY_MS, Date.parse(nextDue));
      if (current) {
        const alive = await this.deps.scheduler.exists(current.id).catch(() => false);
        if (alive && current.at <= targetMs + 250) {
          this.deps.events.markScheduled();
          return true;
        }
        const newId = await this.deps.scheduler.schedule(new Date(targetMs));
        this.deps.settings.setJson(DISPATCHER_SCHEDULE_KEY, {
          id: newId,
          at: targetMs,
          generation: (current.generation ?? 0) + 1,
        } satisfies StoredSchedule);
        if (alive && current.id !== newId) {
          await this.deps.scheduler.cancel(current.id).catch(() => undefined);
        }
        this.deps.events.markScheduled();
        return true;
      }

      const newId = await this.deps.scheduler.schedule(new Date(targetMs));
      this.deps.settings.setJson(DISPATCHER_SCHEDULE_KEY, {
        id: newId,
        at: targetMs,
        generation: 1,
      } satisfies StoredSchedule);
      this.deps.events.markScheduled();
      return true;
    });
  }

  /**
   * Called on Durable Object startup (`TalorysAgent.onStart`):
   * recovers interrupted action runs, expired/abandoned event leases, expired approvals,
   * and unscheduled pending events. Idempotent.
   */
  async reconcile(): Promise<{ recovered: number; recoveredRuns: number; scheduled: boolean }> {
    const recoveredRuns = this.deps.executor.recoverInterruptedRuns();
    const recovered = this.deps.events.releaseExpiredLeases(this.activeClaims, { startup: this.activeClaims.size === 0 });
    const expiredApprovals = this.deps.actionRuns.expireStaleApprovals();
    if (expiredApprovals.eventIds.length > 0) {
      this.deps.executor.reconcileEventStatuses(expiredApprovals.eventIds);
    }
    this.maybeRunRetention();
    const scheduled = await this.reconcileScheduling();
    return { recovered, recoveredRuns, scheduled };
  }

  /**
   * Processes up to one bounded batch of due events, claiming ONE event at a time so an
   * unexpected exception on one event never strands remaining events. Always reconciles
   * pending work and scheduling before exiting.
   */
  async processBatch(opts: { maxBatch?: number; firedScheduleId?: string } = {}): Promise<DispatchBatchResult> {
    const maxBatch = opts.maxBatch ?? EVENT_LIMITS.dispatcherBatchSize;
    const result: DispatchBatchResult = {
      processed: 0,
      completed: 0,
      partially_failed: 0,
      ignored: 0,
      awaiting_approval: 0,
      retried: 0,
      failed: 0,
      cancelled: 0,
      remaining: false,
    };

    // Ignore stale replaced alarm callbacks cleanly without touching the newer schedule marker.
    if (opts.firedScheduleId) {
      const stored = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
      if (stored && stored.id !== opts.firedScheduleId) {
        const newerAlive = await this.deps.scheduler.exists(stored.id).catch(() => false);
        if (newerAlive) return result;
      }
    }

    if (this.dispatching) {
      // Another batch is already active in this DO; ensure follow-up work stays scheduled.
      await this.reconcileScheduling(opts.firedScheduleId).catch(() => undefined);
      return result;
    }

    this.dispatching = true;
    try {
      // Recover expired leases (including abandoned claims from the same DO instance).
      this.deps.events.releaseExpiredLeases(this.activeClaims);
      const expiredApprovals = this.deps.actionRuns.expireStaleApprovals();
      if (expiredApprovals.eventIds.length > 0) {
        this.deps.executor.reconcileEventStatuses(expiredApprovals.eventIds);
      }

      for (let i = 0; i < maxBatch; i++) {
        const claimToken = `claim-${crypto.randomUUID()}`;
        const event = this.deps.events.claimNextDue(claimToken, EVENT_LIMITS.processingLeaseMs);
        if (!event) break;

        this.activeClaims.add(claimToken);
        result.processed++;
        let outcome: TalorysEvent["status"];
        try {
          outcome = await this.processOneIsolated(event, claimToken);
        } catch (unexpected) {
          outcome = this.handleUnexpectedEventError(event, claimToken, unexpected);
        } finally {
          this.activeClaims.delete(claimToken);
        }

        if (outcome === "completed") result.completed++;
        else if (outcome === "partially_failed") result.partially_failed++;
        else if (outcome === "ignored") result.ignored++;
        else if (outcome === "awaiting_approval") result.awaiting_approval++;
        else if (outcome === "retry_scheduled") result.retried++;
        else if (outcome === "failed") result.failed++;
        else if (outcome === "cancelled") result.cancelled++;
      }

      this.maybeRunRetention();
      return result;
    } finally {
      this.dispatching = false;
      try {
        result.remaining = await this.reconcileScheduling(opts.firedScheduleId);
      } catch (err) {
        console.error("Failed to reconcile event dispatcher schedule", err instanceof Error ? err.message : String(err));
      }
      this.deps.onNotificationsChanged?.();
    }
  }

  private async processOneIsolated(event: TalorysEvent, claimToken: string): Promise<TalorysEvent["status"]> {
    if (this.onBeforeProcessEvent) await this.onBeforeProcessEvent(event);

    // 1. Re-verify authoritative source enablement, authorization revision, and allowed event types.
    const source = this.deps.sources.get(event.source_id);
    if (!source?.enabled) {
      this.deps.events.updateProcessingOutcome(
        event.id,
        {
          status: "cancelled",
          processed_at: new Date().toISOString(),
          last_error: source ? "Event source is disabled." : "Event source was deleted.",
        },
        claimToken,
      );
      return "cancelled";
    }
    if (event.source_auth_revision > 0 && event.source_auth_revision !== source.authorization_revision) {
      this.deps.events.updateProcessingOutcome(
        event.id,
        {
          status: "cancelled",
          processed_at: new Date().toISOString(),
          last_error: "Source authorization changed after this event was ingested.",
        },
        claimToken,
      );
      return "cancelled";
    }
    if (!isEventTypeAllowed(event.event_type, source.allowed_event_types)) {
      this.deps.events.updateProcessingOutcome(
        event.id,
        {
          status: "cancelled",
          processed_at: new Date().toISOString(),
          last_error: `Event type "${event.event_type}" is no longer permitted by this source.`,
        },
        claimToken,
      );
      return "cancelled";
    }

    const capturedAuthRev = source.authorization_revision;
    let currentEvent = event;

    // 2. Build & persist stable execution plan ONCE before any irreversible action runs.
    if (!currentEvent.plan_created_at) {
      const enabledRules = this.deps.rules.listEnabled();

      // Tight AI classification eligibility: rule-level AI only triggers if the event matches
      // that rule's deterministic trigger (source_id, source_type, AND event_type pattern).
      const aiPermittedBefore =
        source.ai_classification_enabled ||
        enabledRules.some(
          (r) =>
            r.ai_classification_enabled &&
            (!r.source_id || r.source_id === currentEvent.source_id) &&
            (!r.source_type || r.source_type === currentEvent.source_type) &&
            matchesEventTypePattern(currentEvent.event_type, r.event_type),
        );

      if (!currentEvent.ai_classification && aiPermittedBefore) {
        const classification = await this.deps.classifier.classify(currentEvent);
        // Revalidate authoritative source, claim, authorization revision (catches disable+re-enable!),
        // allowed event types, and AI permission after asynchronous inference returns.
        const freshSource = this.deps.sources.get(currentEvent.source_id);
        if (
          !freshSource?.enabled ||
          freshSource.authorization_revision !== capturedAuthRev ||
          !isEventTypeAllowed(currentEvent.event_type, freshSource.allowed_event_types)
        ) {
          this.deps.events.updateProcessingOutcome(
            currentEvent.id,
            {
              status: "cancelled",
              processed_at: new Date().toISOString(),
              last_error: !freshSource?.enabled
                ? "Event source was disabled or deleted during AI classification."
                : "Source authorization changed during AI classification.",
            },
            claimToken,
          );
          return "cancelled";
        }
        const aiStillPermitted =
          freshSource.ai_classification_enabled ||
          this.deps.rules
            .listEnabled()
            .some(
              (r) =>
                r.ai_classification_enabled &&
                (!r.source_id || r.source_id === currentEvent.source_id) &&
                (!r.source_type || r.source_type === currentEvent.source_type) &&
                matchesEventTypePattern(currentEvent.event_type, r.event_type),
            );
        if (classification && aiStillPermitted) {
          const saved = this.deps.events.saveClassification(currentEvent.id, classification, claimToken);
          if (!saved) return this.deps.events.get(currentEvent.id)?.status ?? "cancelled";
          currentEvent = { ...currentEvent, ai_classification: classification };
        }
      }

      // Persist the entire execution plan atomically with strict claim + auth fencing BEFORE side effects.
      const planned = this.persistExecutionPlan(currentEvent, claimToken, capturedAuthRev);
      if (!planned) {
        return this.deps.events.get(currentEvent.id)?.status ?? "cancelled";
      }
      currentEvent = this.deps.events.require(currentEvent.id);
    }

    // 3. Execute ONLY eligible unfinished runs from the persisted execution plan.
    const plannedRuns = this.deps.actionRuns.listInternalForEvent(currentEvent.id);
    if (plannedRuns.length === 0) {
      this.deps.events.updateProcessingOutcome(
        currentEvent.id,
        {
          status: "ignored",
          processed_at: new Date().toISOString(),
          last_error: null,
        },
        claimToken,
      );
      this.deps.sources.recordDelivery(source.id, "healthy", null);
      return "ignored";
    }

    let anyRetryableError: string | null = null;
    const touchedRuleResults = new Map<string, { failed: string | null; awaiting: boolean; succeeded: boolean }>();

    for (const run of plannedRuns) {
      if (run.status === "succeeded") {
        if (run.action_type === "ignore_event") {
          this.deps.actionRuns.skipRemainingAfterIgnore(currentEvent.id, run.id);
          break;
        }
        continue;
      }
      if (run.status === "skipped" || run.status === "cancelled" || run.status === "awaiting_approval") {
        continue;
      }

      const outcome = this.deps.executor.executePlannedRun(currentEvent, run);
      if (run.rule_id) {
        const entry = touchedRuleResults.get(run.rule_id) ?? { failed: null, awaiting: false, succeeded: false };
        if (outcome.run.status === "failed") entry.failed = outcome.run.error ?? "Action failed.";
        if (outcome.awaitingApproval) entry.awaiting = true;
        if (outcome.run.status === "succeeded") entry.succeeded = true;
        touchedRuleResults.set(run.rule_id, entry);
      }

      if (outcome.sourceRevoked) {
        // Cancel remaining unfinished runs for this event while preserving any already-succeeded effects.
        this.deps.actionRuns.cancelUnfinishedForSource(
          currentEvent.source_id,
          outcome.run.error ?? "Source authorization changed during processing.",
        );
        break;
      }
      if (outcome.ignored) {
        // Terminal ignore stops subsequent automatic actions and marks remaining pending runs `skipped`.
        this.deps.actionRuns.skipRemainingAfterIgnore(currentEvent.id, run.id);
        break;
      }
      if (outcome.run.status === "failed" && outcome.retryable) {
        anyRetryableError = outcome.run.error ?? "Retryable action failure.";
      }
    }

    for (const [ruleId, r] of touchedRuleResults) {
      if (this.deps.rules.get(ruleId)) {
        this.deps.rules.recordExecution(ruleId, r.failed ? "failed" : r.awaiting ? "awaiting_approval" : "succeeded", r.failed);
      }
    }

    // 4. Compute authoritative aggregate event status via centralized state machine.
    const latestRuns = this.deps.actionRuns.listForEvent(currentEvent.id);
    const nowIso = new Date().toISOString();

    if (anyRetryableError && currentEvent.attempts < EVENT_LIMITS.maxProcessingAttempts) {
      const baseDelay =
        EVENT_LIMITS.retryDelaysMs[Math.min(currentEvent.attempts - 1, EVENT_LIMITS.retryDelaysMs.length - 1)] ?? 300_000;
      const jitter = Math.floor(Math.random() * 5_000);
      const nextAttempt = new Date(Date.now() + baseDelay + jitter).toISOString();
      this.deps.events.updateProcessingOutcome(
        currentEvent.id,
        {
          status: "retry_scheduled",
          next_attempt_at: nextAttempt,
          last_error: anyRetryableError,
          scheduling_state: "needed",
        },
        claimToken,
      );
      this.deps.sources.recordDelivery(source.id, "error", anyRetryableError);
      return "retry_scheduled";
    }

    const agg = computeAggregateEventStatus(latestRuns);
    const updated = this.deps.events.updateProcessingOutcome(
      currentEvent.id,
      {
        status: agg.status,
        processed_at: nowIso,
        last_error: agg.lastError,
      },
      claimToken,
    );
    if (!updated) return this.deps.events.get(currentEvent.id)?.status ?? "cancelled";

    if (agg.status === "failed" || agg.status === "partially_failed") {
      this.deps.sources.recordDelivery(source.id, "error", agg.lastError);
      if (agg.lastError) this.maybeNotifyFailure(source.id, source.name, currentEvent.title, agg.lastError);
    } else {
      this.deps.sources.recordDelivery(source.id, "healthy", null);
    }
    return agg.status;
  }

  /**
   * Builds and persists the event's stable execution plan inside one atomic, claim-fenced SQLite
   * transaction BEFORE any side effect runs. Any stale claim, revoked authorization, or failed
   * `markPlanCreated` aborts via `PlanAbortError` so the entire transaction rolls back cleanly
   * with zero orphaned `tal_event_action_runs` records.
   */
  private persistExecutionPlan(event: TalorysEvent, claimToken: string, expectedSourceAuthRev: number): boolean {
    try {
      return this.deps.db.transaction(() => {
        // 1. Re-validate event existence, non-imported flag, active processing claim, and once-only plan guard.
        const freshEvent = this.deps.events.getRow(event.id);
        if (
          !freshEvent ||
          freshEvent.is_imported === 1 ||
          freshEvent.status !== "processing" ||
          freshEvent.lease_owner !== claimToken ||
          freshEvent.plan_created_at !== null
        ) {
          throw new PlanAbortError(freshEvent?.status ?? "cancelled");
        }

        // 2. Re-validate authoritative source enablement, authorization revision, and allowed event types.
        const source = this.deps.sources.get(event.source_id);
        if (
          !source?.enabled ||
          source.authorization_revision !== expectedSourceAuthRev ||
          !isEventTypeAllowed(event.event_type, source.allowed_event_types)
        ) {
          this.deps.events.updateProcessingOutcome(
            event.id,
            {
              status: "cancelled",
              processed_at: new Date().toISOString(),
              last_error: !source
                ? "Event source was deleted."
                : !source.enabled
                  ? "Event source is disabled."
                  : "Source authorization changed before execution plan was created.",
            },
            claimToken,
          );
          return false;
        }

        // 3. Construct deterministic execution plan, stopping immediately on unconditional `ignore_event`
        //    and tracking any omitted excess actions when `maxActionsPerEvent` is reached.
        const enabledRules = this.deps.rules.listEnabled();
        const matchedRules: EventMatchedRule[] = [];
        const maxActionsPerEvent = EVENT_LIMITS.maxActionsPerEvent;
        let plannedCount = 0;
        let omittedActions = 0;
        let stoppedByIgnore = false;

        for (const rule of enabledRules) {
          if (stoppedByIgnore) break;
          const { matched } = matchRule(rule, event);
          if (!matched) continue;
          matchedRules.push({ rule_id: rule.id, rule_name: rule.name, rule_version: rule.version });

          for (const action of rule.actions) {
            if (plannedCount >= maxActionsPerEvent) {
              omittedActions++;
              continue;
            }
            plannedCount++;
            // Stable execution identity: independent of rule version so rule edits never duplicate completed actions.
            const idempotencyKey = `${event.id}:${rule.id}:${action.id}`;
            this.deps.actionRuns.ensureRun({
              event_id: event.id,
              rule_id: rule.id,
              rule_name: rule.name,
              rule_version: rule.version,
              action_id: action.id,
              action_type: action.type,
              action_config: action,
              source_auth_revision: source.authorization_revision,
              status: "pending",
              idempotency_key: idempotencyKey,
            });
            if (action.type === "ignore_event") {
              stoppedByIgnore = true;
              break;
            }
          }
        }

        // 4. If no deterministic rule matched and AI suggested a reviewable action, persist an approval request.
        if (matchedRules.length === 0 && event.ai_classification) {
          const ai = event.ai_classification;
          if (
            (ai.suggested_action === "create_task" ||
              ai.suggested_action === "create_note" ||
              ai.suggested_action === "send_notification" ||
              ai.suggested_action === "propose_memory") &&
            source.ai_classification_enabled
          ) {
            const preview = this.deps.executor.buildAiSuggestionPreview(event, ai.suggested_action, ai.summary);
            const expiresAt = new Date(Date.now() + EVENT_LIMITS.approvalExpiryMs).toISOString();
            this.deps.actionRuns.ensureRun({
              event_id: event.id,
              rule_id: null,
              rule_name: "AI suggestion",
              rule_version: 0,
              action_id: `ai-${ai.suggested_action}`,
              action_type: ai.suggested_action,
              source_auth_revision: source.authorization_revision,
              approval_expires_at: expiresAt,
              status: "awaiting_approval",
              idempotency_key: `${event.id}:ai:${ai.suggested_action}`,
              rendered_preview: preview,
            });
          }
        }

        const planWarning =
          omittedActions > 0
            ? `Action limit (${maxActionsPerEvent}) reached; ${omittedActions} additional action${omittedActions === 1 ? "" : "s"} omitted.`
            : null;

        this.onBeforeMarkPlanCreated?.(event.id);

        const marked = this.deps.events.markPlanCreated(event.id, matchedRules, claimToken, planWarning);
        if (!marked) {
          // Force full SQLite rollback so zero orphaned action runs survive a failed/stale markPlanCreated!
          throw new PlanAbortError(this.deps.events.get(event.id)?.status ?? "cancelled");
        }

        if (planWarning) {
          this.deps.activity.record("event.action_limit_reached", `${event.title.slice(0, 80)}: ${planWarning}`);
        }
        return true;
      });
    } catch (error) {
      if (error instanceof PlanAbortError) return false;
      throw error;
    }
  }

  /** Isolates unexpected exceptions to the failing event, bounded by maxProcessingAttempts. */
  private handleUnexpectedEventError(event: TalorysEvent, claimToken: string, error: unknown): TalorysEvent["status"] {
    const message = error instanceof Error ? error.message : String(error);
    if (event.attempts < EVENT_LIMITS.maxProcessingAttempts) {
      const baseDelay =
        EVENT_LIMITS.retryDelaysMs[Math.min(event.attempts - 1, EVENT_LIMITS.retryDelaysMs.length - 1)] ?? 300_000;
      const nextAttempt = new Date(Date.now() + baseDelay).toISOString();
      this.deps.events.updateProcessingOutcome(
        event.id,
        {
          status: "retry_scheduled",
          next_attempt_at: nextAttempt,
          last_error: `Unexpected processing error: ${message}`,
          scheduling_state: "needed",
        },
        claimToken,
      );
      return "retry_scheduled";
    }
    this.deps.events.updateProcessingOutcome(
      event.id,
      {
        status: "failed",
        processed_at: new Date().toISOString(),
        last_error: `Unexpected processing error: ${message}`,
      },
      claimToken,
    );
    const source = this.deps.sources.get(event.source_id);
    if (source) {
      this.deps.sources.recordDelivery(source.id, "error", message);
      this.maybeNotifyFailure(source.id, source.name, event.title, message);
    }
    return "failed";
  }

  /** Bounded failure notification policy: cooldown per source + daily cap to avoid alert storms. */
  private maybeNotifyFailure(sourceId: string, sourceName: string, eventTitle: string, error: string): void {
    const nowMs = Date.now();
    const lastAt = this.lastFailureNotifyAt.get(sourceId) ?? 0;
    if (nowMs - lastAt < FAILURE_NOTIFY_COOLDOWN_MS) return;

    const day = UsageService.day();
    const sentToday =
      this.deps.db.one<{ n: number }>(`SELECT failure_notifications AS n FROM tal_event_daily_counts WHERE day = ?`, day)?.n ?? 0;
    if (sentToday >= MAX_FAILURE_NOTIFICATIONS_PER_DAY) return;

    this.lastFailureNotifyAt.set(sourceId, nowMs);
    this.deps.db.run(
      `INSERT INTO tal_event_daily_counts (day, failure_notifications) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET failure_notifications = failure_notifications + 1`,
      day,
    );
    this.deps.notifications.create({
      title: `Event processing failed (${sourceName})`,
      body: `Event "${eventTitle.slice(0, 120)}" failed: ${error.slice(0, 240)}\n\nOpen Events to inspect or retry.`,
    });
  }

  /** Throttled periodic retention cleanup (also callable from ingestion/ping paths). */
  maybeRunRetention(): void {
    const lastRun = this.deps.settings.getJson<number>(RETENTION_LAST_RUN_KEY) ?? 0;
    if (Date.now() - lastRun < RETENTION_INTERVAL_MS) return;
    try {
      const report = this.deps.retention.cleanup();
      if (report.expired_approval_event_ids.length > 0) {
        this.deps.executor.reconcileEventStatuses(report.expired_approval_event_ids);
      }
      this.deps.settings.setJson(RETENTION_LAST_RUN_KEY, Date.now());
    } catch (error) {
      console.warn("Event retention cleanup skipped", error instanceof Error ? error.message : String(error));
    }
  }
}
