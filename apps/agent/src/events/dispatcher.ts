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
import type { EventRetentionService } from "./retention";
import { matchRule } from "./rules";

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

interface StoredSchedule {
  id: string;
  at: number;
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
  ignored: number;
  awaiting_approval: number;
  retried: number;
  failed: number;
  cancelled: number;
  remaining: boolean;
}

/**
 * Persistent, coalesced, bounded event dispatcher.
 * - Claims pending / due-retry events atomically with a lease
 * - Prevents overlapping runs within the same Durable Object instance
 * - Recovers interrupted runs after restart via `reconcile()`
 * - Re-checks source & rule authorization before executing actions
 * - Supports bounded retries with backoff (1m, 5m, then failed)
 * - Runs bounded retention cleanup periodically
 */
export class EventDispatcher {
  private dispatching = false;
  private readonly leaseOwner = `do-${crypto.randomUUID().slice(0, 8)}`;
  /** Per-source timestamp of the last failure notification to prevent alert storms. */
  private readonly lastFailureNotifyAt = new Map<string, number>();

  constructor(private readonly deps: DispatcherDeps) {}

  /**
   * Ensures a single coalesced SDK schedule is armed for `at` (or sooner if one already exists earlier).
   */
  async ensureScheduled(at = new Date(Date.now() + 500)): Promise<void> {
    const targetMs = Math.max(Date.now() + 100, at.getTime());
    const stored = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
    if (stored) {
      const alive = await this.deps.scheduler.exists(stored.id).catch(() => false);
      if (alive && stored.at <= targetMs + 250) return;
      if (alive) await this.deps.scheduler.cancel(stored.id).catch(() => undefined);
    }
    const id = await this.deps.scheduler.schedule(new Date(targetMs));
    this.deps.settings.setJson(DISPATCHER_SCHEDULE_KEY, { id, at: targetMs } satisfies StoredSchedule);
  }

  /**
   * Called on Durable Object startup (`TalorysAgent.onStart`):
   * recovers events whose processing was interrupted by a restart and ensures pending work is scheduled.
   */
  async reconcile(): Promise<{ recovered: number; scheduled: boolean }> {
    const recovered = this.deps.events.releaseExpiredLeases(this.dispatching ? this.leaseOwner : null);
    this.maybeRunRetention();
    const nextDue = this.deps.events.nextDueAt();
    if (nextDue) {
      const dueMs = Math.max(Date.now() + 500, Date.parse(nextDue));
      await this.ensureScheduled(new Date(dueMs));
      return { recovered, scheduled: true };
    }
    return { recovered, scheduled: false };
  }

  /** Processes up to one bounded batch of due events, then re-arms the coalesced schedule if more remain. */
  async processBatch(maxBatch = EVENT_LIMITS.dispatcherBatchSize): Promise<DispatchBatchResult> {
    const result: DispatchBatchResult = {
      processed: 0,
      completed: 0,
      ignored: 0,
      awaiting_approval: 0,
      retried: 0,
      failed: 0,
      cancelled: 0,
      remaining: false,
    };

    if (this.dispatching) return result;
    this.dispatching = true;
    try {
      // Clear consumed schedule marker.
      this.deps.settings.delete(DISPATCHER_SCHEDULE_KEY);
      // Recover any expired leases from interrupted attempts.
      this.deps.events.releaseExpiredLeases(this.leaseOwner);

      const claimed = this.deps.events.claimDueBatch(maxBatch, this.leaseOwner, EVENT_LIMITS.processingLeaseMs);
      for (const event of claimed) {
        result.processed++;
        const outcome = await this.processOne(event);
        if (outcome === "completed") result.completed++;
        else if (outcome === "ignored") result.ignored++;
        else if (outcome === "awaiting_approval") result.awaiting_approval++;
        else if (outcome === "retry_scheduled") result.retried++;
        else if (outcome === "failed") result.failed++;
        else if (outcome === "cancelled") result.cancelled++;
      }

      this.maybeRunRetention();
      const nextDue = this.deps.events.nextDueAt();
      if (nextDue) {
        result.remaining = true;
        const nextMs = Math.max(Date.now() + 500, Date.parse(nextDue));
        await this.ensureScheduled(new Date(nextMs));
      }
      this.deps.onNotificationsChanged?.();
      return result;
    } finally {
      this.dispatching = false;
    }
  }

  private async processOne(event: TalorysEvent): Promise<TalorysEvent["status"]> {
    // 1. Re-verify source authorization before touching rules or AI.
    const source = this.deps.sources.get(event.source_id);
    if (!source?.enabled) {
      this.deps.events.updateProcessingOutcome(event.id, {
        status: "cancelled",
        processed_at: new Date().toISOString(),
        last_error: source ? "Event source is disabled." : "Event source was deleted.",
      });
      return "cancelled";
    }

    const enabledRules = this.deps.rules.listEnabled();

    // 2. Optional AI classification (off by default, persisted once so retries don't re-infer).
    const needsAi =
      !event.ai_classification &&
      (source.ai_classification_enabled ||
        enabledRules.some(
          (r) =>
            r.ai_classification_enabled &&
            (!r.source_id || r.source_id === event.source_id) &&
            (!r.source_type || r.source_type === event.source_type),
        ));

    let currentEvent = event;
    if (needsAi) {
      const classification = await this.deps.classifier.classify(currentEvent);
      if (classification) {
        this.deps.events.saveClassification(currentEvent.id, classification);
        currentEvent = { ...currentEvent, ai_classification: classification };
      }
    }

    // 3. Evaluate deterministic rules in deterministic order (priority ASC, created_at ASC, id ASC).
    const matchedRules: EventMatchedRule[] = [];
    let anySucceeded = false;
    let anyAwaitingApproval = false;
    let anyRetryableError: string | null = null;
    let anyPermanentError: string | null = null;
    let explicitlyIgnored = false;
    let totalActionsExecuted = 0;
    const maxActionsPerEvent = EVENT_LIMITS.maxActionsPerRule * 3; // bounded cap across overlapping rules

    for (const rule of enabledRules) {
      const { matched } = matchRule(rule, currentEvent);
      if (!matched) continue;

      matchedRules.push({ rule_id: rule.id, rule_name: rule.name, rule_version: rule.version });

      let ruleFailed: string | null = null;
      let ruleAwaiting = false;
      for (const action of rule.actions) {
        if (totalActionsExecuted >= maxActionsPerEvent) {
          ruleFailed = `Action execution limit (${maxActionsPerEvent}) reached for this event.`;
          anyPermanentError = ruleFailed;
          break;
        }
        totalActionsExecuted++;
        const outcome = this.deps.executor.executeRuleAction(currentEvent, rule, action);
        if (outcome.ignored) {
          explicitlyIgnored = true;
          break;
        }
        if (outcome.awaitingApproval) {
          anyAwaitingApproval = true;
          ruleAwaiting = true;
        } else if (outcome.run.status === "succeeded") {
          anySucceeded = true;
        } else if (outcome.run.status === "failed") {
          ruleFailed = outcome.run.error ?? "Action execution failed.";
          if (outcome.retryable) anyRetryableError = ruleFailed;
          else anyPermanentError = ruleFailed;
        } else if (outcome.run.status === "cancelled") {
          // Source or rule changed mid-processing — re-check source state immediately.
          const latestSource = this.deps.sources.get(currentEvent.source_id);
          if (!latestSource?.enabled) {
            this.deps.events.updateProcessingOutcome(currentEvent.id, {
              status: "cancelled",
              processed_at: new Date().toISOString(),
              last_error: "Event source was disabled during processing.",
              matched_rules: matchedRules,
            });
            return "cancelled";
          }
        }
      }

      this.deps.rules.recordExecution(
        rule.id,
        ruleFailed ? "failed" : ruleAwaiting ? "awaiting_approval" : "succeeded",
        ruleFailed,
      );

      if (explicitlyIgnored) break;
    }

    // 4. If no rule matched, check whether optional AI classification suggested a reviewable action.
    if (matchedRules.length === 0) {
      const ai = currentEvent.ai_classification;
      if (
        ai &&
        (ai.suggested_action === "create_task" ||
          ai.suggested_action === "create_note" ||
          ai.suggested_action === "send_notification" ||
          ai.suggested_action === "propose_memory")
      ) {
        this.deps.executor.queueAiSuggestion(currentEvent, ai.suggested_action, ai.summary);
        anyAwaitingApproval = true;
      } else {
        this.deps.events.updateProcessingOutcome(currentEvent.id, {
          status: "ignored",
          processed_at: new Date().toISOString(),
          matched_rules: [],
          last_error: null,
        });
        this.deps.sources.recordDelivery(source.id, "healthy", null);
        return "ignored";
      }
    }

    // 5. Determine final event status, retry backoff, and bounded notifications.
    const nowIso = new Date().toISOString();
    if (explicitlyIgnored) {
      this.deps.events.updateProcessingOutcome(currentEvent.id, {
        status: "ignored",
        processed_at: nowIso,
        matched_rules: matchedRules,
        last_error: null,
      });
      this.deps.sources.recordDelivery(source.id, "healthy", null);
      return "ignored";
    }

    if (anyRetryableError) {
      const attempts = currentEvent.attempts;
      if (attempts < EVENT_LIMITS.maxProcessingAttempts) {
        const baseDelay = EVENT_LIMITS.retryDelaysMs[Math.min(attempts - 1, EVENT_LIMITS.retryDelaysMs.length - 1)] ?? 300_000;
        const jitter = Math.floor(Math.random() * 5_000);
        const nextAttempt = new Date(Date.now() + baseDelay + jitter).toISOString();
        this.deps.events.updateProcessingOutcome(currentEvent.id, {
          status: "retry_scheduled",
          next_attempt_at: nextAttempt,
          last_error: anyRetryableError,
          matched_rules: matchedRules,
        });
        this.deps.sources.recordDelivery(source.id, "error", anyRetryableError);
        return "retry_scheduled";
      }
      this.deps.events.updateProcessingOutcome(currentEvent.id, {
        status: "failed",
        processed_at: nowIso,
        last_error: anyRetryableError,
        matched_rules: matchedRules,
      });
      this.deps.sources.recordDelivery(source.id, "error", anyRetryableError);
      this.maybeNotifyFailure(source.id, source.name, currentEvent.title, anyRetryableError);
      return "failed";
    }

    if (anyPermanentError && !anySucceeded && !anyAwaitingApproval) {
      this.deps.events.updateProcessingOutcome(currentEvent.id, {
        status: "failed",
        processed_at: nowIso,
        last_error: anyPermanentError,
        matched_rules: matchedRules,
      });
      this.deps.sources.recordDelivery(source.id, "error", anyPermanentError);
      this.maybeNotifyFailure(source.id, source.name, currentEvent.title, anyPermanentError);
      return "failed";
    }

    if (anyAwaitingApproval) {
      this.deps.events.updateProcessingOutcome(currentEvent.id, {
        status: "awaiting_approval",
        processed_at: nowIso,
        last_error: anyPermanentError,
        matched_rules: matchedRules,
      });
      this.deps.sources.recordDelivery(source.id, "healthy", null);
      return "awaiting_approval";
    }

    this.deps.events.updateProcessingOutcome(currentEvent.id, {
      status: "completed",
      processed_at: nowIso,
      last_error: anyPermanentError,
      matched_rules: matchedRules,
    });
    this.deps.sources.recordDelivery(source.id, "healthy", null);
    return "completed";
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

  private maybeRunRetention(): void {
    const lastRun = this.deps.settings.getJson<number>(RETENTION_LAST_RUN_KEY) ?? 0;
    if (Date.now() - lastRun < RETENTION_INTERVAL_MS) return;
    try {
      this.deps.retention.cleanup();
      this.deps.settings.setJson(RETENTION_LAST_RUN_KEY, Date.now());
    } catch (error) {
      console.warn("Event retention cleanup skipped", error instanceof Error ? error.message : String(error));
    }
  }
}
