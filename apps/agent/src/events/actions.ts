import {
  EVENT_LIMITS,
  type EventActionRun,
  type EventRuleAction,
  type Memory,
  type MemoryCategory,
  type Notification,
  type TalorysEvent,
  type TaskPriority,
  memoryCreateSchema,
  noteCreateSchema,
  taskCreateSchema,
} from "@talorys/shared";
import { AppError, ValidationError } from "../api/errors";
import { type Database, newId } from "../db/database";
import type { NotificationRepository } from "../db/repositories/automations";
import type { EventActionRunInternal, EventActionRunRepository } from "../db/repositories/event-action-runs";
import type { EventRuleRepository } from "../db/repositories/event-rules";
import type { EventSourceRepository } from "../db/repositories/event-sources";
import type { EventRepository } from "../db/repositories/events";
import type { NoteRepository, ProjectRepository } from "../db/repositories/notes";
import type { TaskRepository } from "../db/repositories/tasks";
import type { MemoryHistoryService } from "../memory";
import type { SettingsService } from "../services/settings";
import type { ActivityLog } from "../services/usage";
import { isEventTypeAllowed, matchesEventTypePattern } from "./normalization";
import { renderAndValidateAction } from "./rules";
import { canManuallyRetryEvent, computeAggregateEventStatus } from "./state";

export interface ActionExecutionOutcome {
  run: EventActionRun;
  ignored?: boolean;
  awaitingApproval?: boolean;
  retryable?: boolean;
  sourceRevoked?: boolean;
}

export interface ActionExecutorDeps {
  db: Database;
  sources: EventSourceRepository;
  events: EventRepository;
  rules: EventRuleRepository;
  actionRuns: EventActionRunRepository;
  tasks: TaskRepository;
  notes: NoteRepository;
  projects: ProjectRepository;
  notifications: NotificationRepository;
  memoryHistory: MemoryHistoryService;
  settings: SettingsService;
  activity: ActivityLog;
}

/**
 * Executes actions from persisted event execution plans and explicit owner approvals.
 * - Separates stable execution identity (`eventId:ruleId:actionId`) from authorization version (`rule_version`)
 * - Revalidates source and rule authorization atomically right before every execution
 * - Commits SQLite effects + action-run completion in a single transaction
 * - Initiates external Web Push delivery strictly AFTER SQLite transaction commit
 */
export class EventActionExecutor {
  constructor(private readonly deps: ActionExecutorDeps) {}

  /**
   * Executes one planned action run for an event (on initial pass or retry).
   * Never re-executes runs that already succeeded, were skipped, were cancelled/rejected,
   * or are awaiting approval.
   */
  executePlannedRun(event: TalorysEvent, run: EventActionRunInternal): ActionExecutionOutcome {
    if (run.status === "succeeded" || run.status === "skipped" || run.status === "cancelled" || run.status === "awaiting_approval") {
      return {
        run,
        ignored: run.action_type === "ignore_event" && run.status === "succeeded",
        awaitingApproval: run.status === "awaiting_approval",
      };
    }

    // 1. Re-check source & rule authorization synchronously right before executing.
    const authError = this.validateRunAuthorization(event, run);
    if (authError) {
      this.deps.actionRuns.markResult(run.id, {
        status: "cancelled",
        error: authError.reason,
      });
      return {
        run: this.deps.actionRuns.require(run.id),
        sourceRevoked: authError.sourceRevoked,
      };
    }

    if (!run.action_config) {
      this.deps.actionRuns.markResult(run.id, {
        status: "failed",
        error: "Missing persisted action configuration.",
      });
      return { run: this.deps.actionRuns.require(run.id), retryable: false };
    }

    const tz = this.deps.settings.get().timezone;
    const preview = renderAndValidateAction(run.action_config, event, tz);
    if (!preview.valid) {
      this.deps.actionRuns.markResult(run.id, {
        status: "failed",
        rendered_preview: preview.rendered,
        error: preview.error ?? "Action fields failed validation.",
      });
      return { run: this.deps.actionRuns.require(run.id), retryable: false };
    }

    if (run.action_type === "propose_memory") {
      // External events never silently establish authoritative personal memories.
      const expiresAt = new Date(Date.now() + EVENT_LIMITS.approvalExpiryMs).toISOString();
      this.deps.actionRuns.markResult(run.id, {
        status: "awaiting_approval",
        rendered_preview: preview.rendered,
        approval_expires_at: expiresAt,
      });
      return { run: this.deps.actionRuns.require(run.id), awaitingApproval: true };
    }

    return this.commitLocalAction(run, event, run.action_type, preview.rendered, true);
  }

  /**
   * Builds a preview payload for an AI-suggested action (queued as awaiting_approval, never auto-executed).
   */
  buildAiSuggestionPreview(
    event: TalorysEvent,
    suggestedAction: "create_task" | "create_note" | "send_notification" | "propose_memory",
    summary: string,
  ): Record<string, unknown> {
    const provenance = `Source: ${event.source_name} (${event.event_type})`;
    if (suggestedAction === "create_task") {
      return {
        title: event.title.slice(0, 300),
        description: `${summary}\n\n${provenance}`,
        priority: "medium",
        project_id: null,
        due_at: null,
      };
    }
    if (suggestedAction === "create_note") {
      return {
        title: event.title.slice(0, 300),
        content: `${summary}\n\n${event.description ? `${event.description}\n\n` : ""}---\n_${provenance}_`,
        project_id: null,
      };
    }
    if (suggestedAction === "send_notification") {
      return {
        title: `${event.source_name}: ${event.title}`.slice(0, 200),
        body: summary.slice(0, 2000),
        destination: "/events",
      };
    }
    return {
      content: `${summary} (${event.source_name})`.slice(0, 2000),
      category: "other",
      source_name: event.source_name,
      event_type: event.event_type,
    };
  }

  /**
   * Owner explicitly approves a pending `propose_memory` or AI-suggested action.
   * Performs authorization validation, claiming, and DB-local entity persistence (including memory
   * insertion!) atomically in one synchronous SQLite transaction so interruptions cannot leave
   * stuck `running` approvals or duplicate memories.
   * Post-commit side effects (Web Push delivery, best-effort memory conflict checks) execute strictly
   * after the SQLite transaction commits.
   */
  async approveRun(runId: string): Promise<EventActionRun> {
    let committedNotification: Notification | null = null;
    let committedMemory: Memory | null = null;
    let shouldRunMemoryChecks = false;

    type ApproveTxResult = { ok: true; run: EventActionRun } | { ok: false; error: AppError };
    const txResult = this.deps.db.transaction((): ApproveTxResult => {
      const existing = this.deps.actionRuns.getInternal(runId);
      if (!existing) throw new AppError("NOT_FOUND", "Event action run not found.");
      if (existing.is_imported) {
        throw new AppError("FORBIDDEN", "Imported historical event actions cannot be executed.");
      }
      if (existing.status !== "awaiting_approval") {
        throw new AppError("CONFLICT", `This action is no longer awaiting approval (status: ${existing.status}).`);
      }

      const event = this.deps.events.get(existing.event_id);
      if (!event) {
        this.deps.actionRuns.markResult(runId, { status: "cancelled", error: "Originating event no longer exists." });
        return { ok: false, error: new AppError("CONFLICT", "Originating event no longer exists.") };
      }
      if (event.is_imported) {
        throw new AppError("FORBIDDEN", "Imported historical event actions cannot be executed.");
      }

      // Check approval expiration (commit the cancelled state before returning CONFLICT).
      if (existing.approval_expires_at && Date.parse(existing.approval_expires_at) <= Date.now()) {
        this.deps.actionRuns.markResult(runId, {
          status: "cancelled",
          error: "Approval expired before owner confirmation.",
        });
        this.reconcileEventStatuses([event.id]);
        return { ok: false, error: new AppError("CONFLICT", "This approval has expired.") };
      }

      // Revalidate authoritative source, rule, version, and AI permissions atomically.
      const authError = this.validateRunAuthorization(event, existing);
      if (authError) {
        this.deps.actionRuns.markResult(runId, {
          status: "cancelled",
          error: authError.reason,
        });
        this.reconcileEventStatuses([event.id]);
        return { ok: false, error: new AppError("CONFLICT", authError.reason) };
      }

      const rendered = existing.rendered_preview ?? {};
      const reservedMemoryId = existing.action_type === "propose_memory" ? (existing.target_entity_id ?? newId()) : undefined;
      const claimed = this.deps.actionRuns.claimApproval(runId, reservedMemoryId);
      if (!claimed) {
        throw new AppError("CONFLICT", "This approval was already handled.");
      }

      if (existing.action_type === "propose_memory") {
        const parsed = memoryCreateSchema.safeParse({
          content: rendered.content,
          category: rendered.category ?? "other",
        });
        if (!parsed.success) throw ValidationError.fromZod(parsed.error);
        const created = this.deps.memoryHistory.createSync({
          id: reservedMemoryId,
          content: parsed.data.content,
          category: parsed.data.category as MemoryCategory,
          source: "event",
        });
        this.deps.activity.record("event.memory_approved", `Approved memory from ${event.source_name}`);
        this.deps.actionRuns.markResult(runId, {
          status: "succeeded",
          target_entity_type: "memory",
          target_entity_id: created.id,
        });
        committedMemory = created;
        shouldRunMemoryChecks = !created.duplicate;
      } else {
        committedNotification = this.applyLocalEffectInsideTx(existing, event, existing.action_type, rendered);
      }

      this.reconcileEventStatuses([event.id]);
      return { ok: true, run: this.deps.actionRuns.require(runId) };
    });

    if (!txResult.ok) throw txResult.error;
    const resultRun = txResult.run;

    // Post-commit external / async side effects (never run if transaction rolled back;
    // push errors never fail or duplicate an already-committed internal notification).
    if (committedNotification) {
      try {
        this.deps.notifications.deliverPush(committedNotification);
      } catch (err) {
        console.warn("Post-approval Web Push delivery failed", err instanceof Error ? err.message : String(err));
      }
    }
    if (committedMemory && shouldRunMemoryChecks) {
      await this.deps.memoryHistory.runPostWriteChecks(committedMemory).catch((err) => {
        console.warn("Post-approval memory conflict check skipped", err instanceof Error ? err.message : String(err));
      });
    }

    return resultRun;
  }

  /** Owner declines a pending approval without creating any entity. Rejected runs stay permanently cancelled. */
  rejectRun(runId: string): EventActionRun {
    return this.deps.db.transaction(() => {
      const existing = this.deps.actionRuns.require(runId);
      if (existing.is_imported) {
        throw new AppError("FORBIDDEN", "Imported historical event actions cannot be modified.");
      }
      if (existing.status !== "awaiting_approval") {
        throw new AppError("CONFLICT", `This action is no longer awaiting approval (status: ${existing.status}).`);
      }
      this.deps.actionRuns.markResult(runId, {
        status: "cancelled",
        error: "Declined by owner.",
      });
      this.reconcileEventStatuses([existing.event_id]);
      return this.deps.actionRuns.require(runId);
    });
  }

  /**
   * Lazy maintenance helper: expires any `awaiting_approval` runs past `approval_expires_at`
   * and reconciles their parent events. Fast indexed no-op when nothing is expired.
   */
  expireStaleApprovalsAndReconcile(): number {
    const expired = this.deps.actionRuns.expireStaleApprovals();
    if (expired.eventIds.length > 0) {
      this.reconcileEventStatuses(expired.eventIds);
    }
    return expired.count;
  }

  /**
   * Validates and schedules an explicit owner manual retry for an event.
   * Manual retry resumes eligible authorized unfinished/failed actions from the existing
   * execution plan — it NEVER reauthorizes revoked actions or replays obsolete events.
   */
  prepareManualRetry(eventId: string): TalorysEvent {
    type RetryTxResult = { ok: true; event: TalorysEvent } | { ok: false; error: AppError };
    const txResult = this.deps.db.transaction((): RetryTxResult => {
      const existing = this.deps.events.require(eventId);
      if (existing.is_imported) {
        return { ok: false, error: new AppError("FORBIDDEN", "Imported historical events cannot be replayed.") };
      }
      if (!canManuallyRetryEvent(existing.status, existing.is_imported)) {
        return {
          ok: false,
          error: new AppError(
            "CONFLICT",
            existing.status === "cancelled"
              ? "Cancelled events cannot be retried because authorization was revoked or declined."
              : `Only failed or partially failed events can be retried (current status: ${existing.status}).`,
          ),
        };
      }
      const source = this.deps.sources.get(existing.source_id);
      if (!source?.enabled) {
        return { ok: false, error: new AppError("CONFLICT", "Cannot retry this event because its source is disabled or deleted.") };
      }
      if (existing.source_auth_revision > 0 && existing.source_auth_revision !== source.authorization_revision) {
        return { ok: false, error: new AppError("CONFLICT", "Cannot retry this event because its source authorization changed after ingestion.") };
      }
      if (!isEventTypeAllowed(existing.event_type, source.allowed_event_types)) {
        return {
          ok: false,
          error: new AppError("CONFLICT", `Cannot retry this event because event type "${existing.event_type}" is no longer allowed by its source.`),
        };
      }

      if (existing.plan_created_at) {
        const runs = this.deps.actionRuns.listInternalForEvent(existing.id);
        let eligibleCount = 0;
        let cancelledNow = 0;
        let lastRevocationReason: string | null = null;
        for (const run of runs) {
          if (run.status !== "failed" && run.status !== "pending") continue;
          const authErr = this.validateRunAuthorization(existing, run);
          if (authErr) {
            this.deps.actionRuns.markResult(run.id, {
              status: "cancelled",
              error: run.error ? `${run.error} (Revoked: ${authErr.reason})` : authErr.reason,
            });
            lastRevocationReason = authErr.reason;
            cancelledNow++;
          } else {
            eligibleCount++;
          }
        }
        if (eligibleCount === 0) {
          if (cancelledNow > 0) this.reconcileEventStatuses([existing.id]);
          return {
            ok: false,
            error: new AppError(
              "CONFLICT",
              lastRevocationReason
                ? `No eligible authorized actions remain to retry: ${lastRevocationReason}`
                : "No eligible authorized actions remain to retry for this event.",
            ),
          };
        }
      }

      return { ok: true, event: this.deps.events.scheduleManualRetry(existing.id) };
    });

    if (!txResult.ok) throw txResult.error;
    return txResult.event;
  }

  /**
   * Recovers any action run left in `running` state after an abrupt DO crash/restart.
   * If its target entity was already persisted, marks `succeeded`; if authorization was
   * revoked, marks `cancelled`; otherwise marks `failed` without silently re-executing effects.
   */
  recoverInterruptedRuns(): number {
    const stuck = this.deps.actionRuns.listInterruptedRunning();
    if (stuck.length === 0) return 0;
    const affectedEvents = new Set<string>();
    this.deps.db.transaction(() => {
      for (const run of stuck) {
        affectedEvents.add(run.event_id);
        const alreadyPersisted = this.targetEntityExists(run);
        if (alreadyPersisted) {
          this.deps.actionRuns.markResult(run.id, { status: "succeeded", error: null });
          continue;
        }
        const event = this.deps.events.get(run.event_id);
        const authErr = event ? this.validateRunAuthorization(event, run) : { reason: "Originating event no longer exists.", sourceRevoked: true };
        if (authErr) {
          this.deps.actionRuns.markResult(run.id, { status: "cancelled", error: authErr.reason });
        } else {
          this.deps.actionRuns.markResult(run.id, {
            status: "failed",
            error: "Action execution was interrupted before completion.",
          });
        }
      }
      this.reconcileEventStatuses([...affectedEvents]);
    });
    return stuck.length;
  }

  /** Reconciles aggregate statuses for affected non-processing events from their action runs. */
  reconcileEventStatuses(eventIds: readonly string[]): void {
    const unique = [...new Set(eventIds)];
    for (const eventId of unique) {
      const ev = this.deps.events.get(eventId);
      if (!ev || ev.is_imported || ev.status === "processing") continue;
      const runs = this.deps.actionRuns.listForEvent(eventId);
      const keepRetry = ev.status === "retry_scheduled" && runs.some((r) => r.status === "pending" || r.status === "failed");
      const agg = computeAggregateEventStatus(runs, { retryScheduled: keepRetry });
      this.deps.events.reconcileNonProcessingStatus(eventId, agg.status, agg.lastError);
    }
  }

  /**
   * Authoritative authorization check for automated rule runs, retries, interrupted-run recovery,
   * and owner approvals. Enforces source existence, enabled state, source authorization revision,
   * current allowed event types, originating rule existence/enablement/version/action identity,
   * and AI classification permission.
   */
  validateRunAuthorization(
    event: TalorysEvent,
    run: Pick<EventActionRun, "rule_id" | "rule_version" | "action_id" | "action_type" | "source_auth_revision" | "is_imported">,
  ): { reason: string; sourceRevoked: boolean } | null {
    if (event.is_imported || run.is_imported) {
      return { reason: "Imported historical events cannot execute actions.", sourceRevoked: false };
    }
    const source = this.deps.sources.get(event.source_id);
    if (!source) {
      return { reason: "Event source was deleted.", sourceRevoked: true };
    }
    if (!source.enabled) {
      return { reason: "Event source is disabled.", sourceRevoked: true };
    }
    if (run.source_auth_revision > 0 && run.source_auth_revision !== source.authorization_revision) {
      return { reason: "Source authorization changed after this action was planned.", sourceRevoked: true };
    }
    if (event.source_auth_revision > 0 && event.source_auth_revision !== source.authorization_revision) {
      return { reason: "Source authorization changed after this event was ingested.", sourceRevoked: true };
    }
    if (!isEventTypeAllowed(event.event_type, source.allowed_event_types)) {
      return { reason: `Event type "${event.event_type}" is no longer permitted by this source.`, sourceRevoked: true };
    }

    if (run.rule_id !== null) {
      const rule = this.deps.rules.get(run.rule_id);
      if (!rule) {
        return { reason: "Originating rule was deleted.", sourceRevoked: false };
      }
      if (!rule.enabled) {
        return { reason: "Originating rule is disabled.", sourceRevoked: false };
      }
      if (rule.version !== run.rule_version) {
        return { reason: "Originating rule was modified since this action was planned.", sourceRevoked: false };
      }
      const actionStillPresent = rule.actions.some((a) => a.id === run.action_id && a.type === run.action_type);
      if (!actionStillPresent) {
        return { reason: "Action was removed from the originating rule.", sourceRevoked: false };
      }
      return null;
    }

    // AI-generated suggestion (rule_id === null): requires active AI classification permission.
    const aiStillPermitted =
      source.ai_classification_enabled ||
      this.deps.rules
        .listEnabled()
        .some(
          (r) =>
            r.ai_classification_enabled &&
            (!r.source_id || r.source_id === event.source_id) &&
            (!r.source_type || r.source_type === event.source_type) &&
            matchesEventTypePattern(event.event_type, r.event_type),
        );
    if (!aiStillPermitted) {
      return { reason: "AI classification is no longer enabled for this source.", sourceRevoked: false };
    }
    return null;
  }

  private targetEntityExists(run: EventActionRun): boolean {
    if (!run.target_entity_id) return false;
    switch (run.target_entity_type) {
      case "task":
        return !!this.deps.tasks.get(run.target_entity_id);
      case "note":
        return !!this.deps.notes.get(run.target_entity_id);
      case "memory":
        return !!this.deps.memoryHistory.lifecycle && !!this.deps.db.one(`SELECT 1 AS x FROM tal_memories WHERE id = ?`, run.target_entity_id);
      case "notification":
        return !!this.deps.db.one(`SELECT 1 AS x FROM tal_notifications WHERE id = ?`, run.target_entity_id);
      default:
        return false;
    }
  }

  private commitLocalAction(
    run: EventActionRunInternal,
    event: TalorysEvent,
    actionType: EventRuleAction["type"],
    rendered: Record<string, unknown>,
    recheckAuth: boolean,
  ): ActionExecutionOutcome {
    if (actionType === "ignore_event") {
      this.deps.db.transaction(() => {
        if (!this.deps.actionRuns.markRunning(run.id, rendered)) return;
        this.deps.actionRuns.markResult(run.id, { status: "succeeded", rendered_preview: rendered });
      });
      return { run: this.deps.actionRuns.require(run.id), ignored: true };
    }

    let committedNotification: Notification | null = null;
    let revokedResult: { reason: string; sourceRevoked: boolean } | null = null;

    try {
      this.deps.db.transaction(() => {
        if (recheckAuth) {
          const authErr = this.validateRunAuthorization(event, run);
          if (authErr) {
            revokedResult = authErr;
            this.deps.actionRuns.markResult(run.id, { status: "cancelled", error: authErr.reason });
            return;
          }
        }
        if (!this.deps.actionRuns.markRunning(run.id, rendered)) {
          return;
        }
        committedNotification = this.applyLocalEffectInsideTx(run, event, actionType, rendered);
      });
    } catch (error) {
      // Transaction rolled back: committedNotification is never dispatched!
      committedNotification = null;
      const msg = error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ValidationError);
      this.deps.actionRuns.markResult(run.id, { status: "failed", error: msg });
      return { run: this.deps.actionRuns.require(run.id), retryable };
    }

    if (revokedResult !== null) {
      const revoked = revokedResult as { reason: string; sourceRevoked: boolean };
      return { run: this.deps.actionRuns.require(run.id), sourceRevoked: revoked.sourceRevoked };
    }

    // Strictly AFTER SQLite commit: initiate best-effort Web Push delivery.
    if (committedNotification) {
      try {
        this.deps.notifications.deliverPush(committedNotification);
      } catch (err) {
        console.warn("Post-commit Web Push delivery failed", err instanceof Error ? err.message : String(err));
      }
    }

    return { run: this.deps.actionRuns.require(run.id) };
  }

  /** Applies one DB-local effect inside an active transaction; returns Notification for post-commit push if created. */
  private applyLocalEffectInsideTx(
    run: EventActionRun,
    event: TalorysEvent,
    actionType: EventRuleAction["type"],
    rendered: Record<string, unknown>,
  ): Notification | null {
    if (actionType === "create_task") {
      const parsed = taskCreateSchema.safeParse(rendered);
      if (!parsed.success) throw ValidationError.fromZod(parsed.error);
      if (parsed.data.project_id && !this.deps.projects.get(parsed.data.project_id)) {
        throw new ValidationError("Configured project no longer exists.");
      }
      const task = this.deps.tasks.create({
        title: parsed.data.title,
        description: parsed.data.description,
        priority: parsed.data.priority as TaskPriority,
        due_at: parsed.data.due_at ?? null,
        project_id: parsed.data.project_id ?? null,
      });
      this.deps.activity.record("event.task_created", `Created task “${task.title}” from ${event.source_name}`);
      this.deps.actionRuns.markResult(run.id, {
        status: "succeeded",
        target_entity_type: "task",
        target_entity_id: task.id,
      });
      return null;
    }

    if (actionType === "create_note") {
      const parsed = noteCreateSchema.safeParse(rendered);
      if (!parsed.success) throw ValidationError.fromZod(parsed.error);
      if (parsed.data.project_id && !this.deps.projects.get(parsed.data.project_id)) {
        throw new ValidationError("Configured project no longer exists.");
      }
      const note = this.deps.notes.create({
        title: parsed.data.title,
        content: parsed.data.content,
        project_id: parsed.data.project_id ?? null,
      });
      this.deps.activity.record("event.note_created", `Created note “${note.title}” from ${event.source_name}`);
      this.deps.actionRuns.markResult(run.id, {
        status: "succeeded",
        target_entity_type: "note",
        target_entity_id: note.id,
      });
      return null;
    }

    if (actionType === "send_notification") {
      const title = String(rendered.title ?? "").trim().slice(0, 200);
      const body = String(rendered.body ?? "").trim().slice(0, 2000);
      if (!title || !body) throw new ValidationError("Notification title and message are required.");
      // Persist WITHOUT invoking Web Push yet — caller dispatches push only after commit!
      const notif = this.deps.notifications.create({ title, body }, { deliverPush: false });
      this.deps.actionRuns.markResult(run.id, {
        status: "succeeded",
        target_entity_type: "notification",
        target_entity_id: notif.id,
      });
      return notif;
    }

    if (actionType === "record_activity") {
      const summary = String(rendered.summary ?? `${event.source_name}: ${event.title}`).trim().slice(0, 400);
      this.deps.activity.record("event.recorded", summary);
      this.deps.actionRuns.markResult(run.id, {
        status: "succeeded",
        target_entity_type: "activity",
        target_entity_id: event.id,
      });
      return null;
    }

    throw new ValidationError(`Unsupported action type: ${actionType}`);
  }
}
