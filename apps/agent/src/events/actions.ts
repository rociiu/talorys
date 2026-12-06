import {
  type EventActionRun,
  type EventRule,
  type EventRuleAction,
  type MemoryCategory,
  type TalorysEvent,
  type TaskPriority,
  memoryCreateSchema,
  noteCreateSchema,
  taskCreateSchema,
} from "@talorys/shared";
import { AppError, ValidationError } from "../api/errors";
import type { Database } from "../db/database";
import type { EventActionRunRepository } from "../db/repositories/event-action-runs";
import type { EventRepository } from "../db/repositories/events";
import type { EventRuleRepository } from "../db/repositories/event-rules";
import type { EventSourceRepository } from "../db/repositories/event-sources";
import type { NotificationRepository } from "../db/repositories/automations";
import type { NoteRepository, ProjectRepository } from "../db/repositories/notes";
import type { TaskRepository } from "../db/repositories/tasks";
import type { MemoryHistoryService } from "../memory";
import type { SettingsService } from "../services/settings";
import type { ActivityLog } from "../services/usage";
import { renderAndValidateAction } from "./rules";

export interface ActionExecutionOutcome {
  run: EventActionRun;
  ignored?: boolean;
  awaitingApproval?: boolean;
  retryable?: boolean;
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
 * Executes explicitly authorized actions for events with database-enforced idempotency.
 * Local SQLite effects (tasks, notes, activity, notification persistence) commit atomically
 * with the action-run state so retries never create duplicate entities.
 */
export class EventActionExecutor {
  constructor(private readonly deps: ActionExecutorDeps) {}

  /**
   * Executes one action of an explicitly matched rule, re-checking source and rule
   * authorization (including rule version!) right before executing.
   */
  executeRuleAction(event: TalorysEvent, rule: EventRule, action: EventRuleAction): ActionExecutionOutcome {
    const idempotencyKey = `${event.id}:${rule.id}:v${rule.version}:${action.id}`;
    const existing = this.deps.actionRuns.getByIdempotencyKey(idempotencyKey);
    if (existing && (existing.status === "succeeded" || existing.status === "skipped" || existing.status === "awaiting_approval")) {
      return {
        run: existing,
        ignored: action.type === "ignore_event" && existing.status === "succeeded",
        awaitingApproval: existing.status === "awaiting_approval",
      };
    }

    // Re-check source & rule authorization right before execution (protects retries too).
    const currentSource = this.deps.sources.get(event.source_id);
    if (!currentSource?.enabled) {
      const run = this.deps.actionRuns.ensureRun({
        event_id: event.id,
        rule_id: rule.id,
        rule_name: rule.name,
        rule_version: rule.version,
        action_id: action.id,
        action_type: action.type,
        idempotency_key: idempotencyKey,
      });
      this.deps.actionRuns.markResult(run.id, {
        status: "cancelled",
        error: "Event source was disabled or deleted before execution.",
      });
      return { run: this.deps.actionRuns.require(run.id) };
    }

    const currentRule = this.deps.rules.get(rule.id);
    if (!currentRule?.enabled || currentRule.version !== rule.version) {
      const run = this.deps.actionRuns.ensureRun({
        event_id: event.id,
        rule_id: rule.id,
        rule_name: rule.name,
        rule_version: rule.version,
        action_id: action.id,
        action_type: action.type,
        idempotency_key: idempotencyKey,
      });
      this.deps.actionRuns.markResult(run.id, {
        status: "cancelled",
        error: "Rule was disabled, deleted, or modified before execution.",
      });
      return { run: this.deps.actionRuns.require(run.id) };
    }

    const tz = this.deps.settings.get().timezone;
    const preview = renderAndValidateAction(action, event, tz);
    const run = this.deps.actionRuns.ensureRun({
      event_id: event.id,
      rule_id: rule.id,
      rule_name: rule.name,
      rule_version: rule.version,
      action_id: action.id,
      action_type: action.type,
      idempotency_key: idempotencyKey,
      rendered_preview: preview.rendered,
    });

    if (!preview.valid) {
      this.deps.actionRuns.markResult(run.id, {
        status: "failed",
        rendered_preview: preview.rendered,
        error: preview.error ?? "Action fields failed validation.",
      });
      return { run: this.deps.actionRuns.require(run.id), retryable: false };
    }

    return this.commitAction(run, event, action.type, preview.rendered, true);
  }

  /**
   * Queues an AI-suggested action for explicit owner approval.
   * AI may suggest an action but NEVER executes unauthorized side effects directly.
   */
  queueAiSuggestion(
    event: TalorysEvent,
    suggestedAction: "create_task" | "create_note" | "send_notification" | "propose_memory",
    summary: string,
  ): EventActionRun {
    const idempotencyKey = `${event.id}:ai-suggestion:${suggestedAction}`;
    const existing = this.deps.actionRuns.getByIdempotencyKey(idempotencyKey);
    if (existing) return existing;

    const provenance = `Source: ${event.source_name} (${event.event_type})`;
    let rendered: Record<string, unknown>;
    if (suggestedAction === "create_task") {
      rendered = {
        title: event.title.slice(0, 300),
        description: `${summary}\n\n${provenance}`,
        priority: "medium",
        project_id: null,
        due_at: null,
      };
    } else if (suggestedAction === "create_note") {
      rendered = {
        title: event.title.slice(0, 300),
        content: `${summary}\n\n${event.description ? `${event.description}\n\n` : ""}---\n_${provenance}_`,
        project_id: null,
      };
    } else if (suggestedAction === "send_notification") {
      rendered = {
        title: `${event.source_name}: ${event.title}`.slice(0, 200),
        body: summary.slice(0, 2000),
        destination: "/events",
      };
    } else {
      rendered = {
        content: `${summary} (${event.source_name})`.slice(0, 2000),
        category: "other",
        source_name: event.source_name,
        event_type: event.event_type,
      };
    }

    const run = this.deps.actionRuns.ensureRun({
      event_id: event.id,
      rule_id: null,
      rule_name: "AI suggestion",
      rule_version: 0,
      action_id: `ai-${suggestedAction}`,
      action_type: suggestedAction,
      idempotency_key: idempotencyKey,
      rendered_preview: rendered,
    });
    this.deps.actionRuns.markResult(run.id, {
      status: "awaiting_approval",
      rendered_preview: rendered,
    });
    return this.deps.actionRuns.require(run.id);
  }

  /**
   * Owner explicitly approves a pending `propose_memory` or AI-suggested action.
   * Atomically claims the run so double-clicks or concurrent tabs execute at most once.
   */
  async approveRun(runId: string): Promise<EventActionRun> {
    const existing = this.deps.actionRuns.require(runId);
    if (existing.status === "succeeded") return existing;
    if (existing.status !== "awaiting_approval") {
      throw new AppError("CONFLICT", `This action is no longer awaiting approval (status: ${existing.status}).`);
    }
    const event = this.deps.events.require(existing.event_id);
    if (event.is_imported) {
      throw new AppError("FORBIDDEN", "Imported historical event actions cannot be executed.");
    }
    const claimed = this.deps.actionRuns.claimApproval(runId);
    if (!claimed) {
      throw new AppError("CONFLICT", "This approval was already handled.");
    }

    const rendered = existing.rendered_preview ?? {};
    try {
      if (existing.action_type === "propose_memory") {
        const parsed = memoryCreateSchema.safeParse({
          content: rendered.content,
          category: rendered.category ?? "other",
        });
        if (!parsed.success) throw ValidationError.fromZod(parsed.error);
        const result = await this.deps.memoryHistory.create({
          content: parsed.data.content,
          category: parsed.data.category as MemoryCategory,
          source: "event",
        });
        this.deps.actionRuns.markResult(runId, {
          status: "succeeded",
          target_entity_type: "memory",
          target_entity_id: result.memory.id,
        });
      } else {
        this.commitAction(existing, event, existing.action_type, rendered, false);
      }
      this.reconcileEventApprovalStatus(event.id);
      return this.deps.actionRuns.require(runId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.deps.actionRuns.markResult(runId, { status: "failed", error: msg });
      this.reconcileEventApprovalStatus(event.id);
      throw error;
    }
  }

  /** Owner declines a pending approval without creating any entity. */
  rejectRun(runId: string): EventActionRun {
    const existing = this.deps.actionRuns.require(runId);
    if (existing.status !== "awaiting_approval") {
      throw new AppError("CONFLICT", `This action is no longer awaiting approval (status: ${existing.status}).`);
    }
    this.deps.actionRuns.markResult(runId, {
      status: "cancelled",
      error: "Declined by owner.",
    });
    this.reconcileEventApprovalStatus(existing.event_id);
    return this.deps.actionRuns.require(runId);
  }

  private reconcileEventApprovalStatus(eventId: string): void {
    const runs = this.deps.actionRuns.listForEvent(eventId);
    if (runs.some((r) => r.status === "awaiting_approval")) return;
    const anySucceeded = runs.some((r) => r.status === "succeeded");
    const anyFailed = runs.some((r) => r.status === "failed");
    const status = anyFailed && !anySucceeded ? "failed" : anySucceeded ? "completed" : "ignored";
    this.deps.events.updateProcessingOutcome(eventId, {
      status,
      processed_at: new Date().toISOString(),
    });
  }

  private commitAction(
    run: EventActionRun,
    event: TalorysEvent,
    actionType: EventRuleAction["type"],
    rendered: Record<string, unknown>,
    isAutomatedRule: boolean,
  ): ActionExecutionOutcome {
    if (actionType === "propose_memory" && isAutomatedRule) {
      // External events must NEVER silently establish authoritative personal memories.
      this.deps.actionRuns.markResult(run.id, {
        status: "awaiting_approval",
        rendered_preview: rendered,
      });
      return { run: this.deps.actionRuns.require(run.id), awaitingApproval: true };
    }

    if (actionType === "ignore_event") {
      this.deps.actionRuns.markRunning(run.id, rendered);
      this.deps.actionRuns.markResult(run.id, { status: "succeeded", rendered_preview: rendered });
      return { run: this.deps.actionRuns.require(run.id), ignored: true };
    }

    // Commit DB-local effect and action-run completion in one transaction so a crash cannot duplicate.
    let pendingNotification: { title: string; body: string } | null = null;
    try {
      this.deps.db.transaction(() => {
        this.deps.actionRuns.markRunning(run.id, rendered);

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
          return;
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
          return;
        }

        if (actionType === "send_notification") {
          const title = String(rendered.title ?? "").trim().slice(0, 200);
          const body = String(rendered.body ?? "").trim().slice(0, 2000);
          if (!title || !body) throw new ValidationError("Notification title and message are required.");
          // NotificationRepository.create persists to tal_notifications AND fires Web Push asynchronously.
          // Doing it inside the transaction guarantees the notification row + action run commit together.
          const notif = this.deps.notifications.create({ title, body });
          pendingNotification = { title: notif.title, body: notif.body };
          this.deps.actionRuns.markResult(run.id, {
            status: "succeeded",
            target_entity_type: "notification",
            target_entity_id: notif.id,
          });
          return;
        }

        if (actionType === "record_activity") {
          const summary = String(rendered.summary ?? `${event.source_name}: ${event.title}`).trim().slice(0, 400);
          this.deps.activity.record("event.recorded", summary);
          this.deps.actionRuns.markResult(run.id, {
            status: "succeeded",
            target_entity_type: "activity",
            target_entity_id: event.id,
          });
          return;
        }
      });

      void pendingNotification;
      return { run: this.deps.actionRuns.require(run.id) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ValidationError);
      this.deps.actionRuns.markResult(run.id, { status: "failed", error: msg });
      return { run: this.deps.actionRuns.require(run.id), retryable };
    }
  }
}
