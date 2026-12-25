import { Agent } from "agents";
import { webSearchTools } from "../tools/web";
import type { Automation } from "@talorys/shared";
import type { Env } from "../env";
import { migrate } from "../db/migrations";
import { createServices, type Services } from "../services/container";
import type { Scheduler } from "./scheduling";
import { AgentRunner, recoverInterruptedTurns } from "./runner";
import { createApi } from "../api/app";
import { CloudflareWorkersAIProvider } from "../ai/workers-ai";
import { MockAIProvider } from "../ai/mock";
import type { AIProvider } from "../ai/provider";
import { localDayBounds, formatLocal } from "../services/time";
import { semanticExtensions } from "../semantic";
import { AppError } from "../api/errors";
import { semanticNeighbors } from "../semantic/neighbors";
import { CLEF_MODEL, type ClefRun } from "../memory/conflict";
import type { EventScheduler } from "../events/dispatcher";
import type { FileJobScheduler } from "../files/jobs";
import { createWorkersAiConverter } from "../files/processing";
import { fileTools } from "../tools/files";

interface AgentState {
  /** Unread notifications, kept in agent state for cheap polling. */
  unread: number;
}

interface AutomationPayload {
  automationId: string;
}

interface EventDispatcherPayload {
  reason: string;
}

interface FileJobsPayload {
  reason: string;
}

const api = createApi();

/**
 * The owner's personal agent. Exactly one instance exists per deployment
 * ("personal-agent"); it owns all data in its SQLite-backed Durable Object.
 */
export class TalorysAgent extends Agent<Env, AgentState> {
  override initialState: AgentState = { unread: 0 };

  private _services: Services | null = null;
  /** In-flight chat turns by conversation, for cancellation. */
  readonly activeRuns = new Map<string, AbortController>();

  get services(): Services {
    if (!this._services) {
      const scheduler: Scheduler = {
        watch: async (seconds) => (await this.scheduleEvery(seconds, "recoverAutomations")).id,
        schedule: async (at, automationId) => {
          const s = await this.schedule<AutomationPayload>(at, "runAutomation", { automationId });
          return s.id;
        },
        cancel: async (id) => {
          await this.cancelSchedule(id);
        },
        exists: async (id) => (await this.getScheduleById(id)) !== undefined,
      };
      const eventScheduler: EventScheduler = {
        schedule: async (at) => {
          const s = await this.schedule<EventDispatcherPayload>(at, "runEventDispatcher", { reason: "dispatch" });
          return s.id;
        },
        cancel: async (id) => {
          await this.cancelSchedule(id);
        },
        exists: async (id) => (await this.getScheduleById(id)) !== undefined,
      };
      const fileScheduler: FileJobScheduler = {
        schedule: async (at) => {
          const s = await this.schedule<FileJobsPayload>(at, "runFileJobs", { reason: "dispatch" });
          return s.id;
        },
        cancel: async (id) => {
          await this.cancelSchedule(id);
        },
        exists: async (id) => (await this.getScheduleById(id)) !== undefined,
      };
      this._services = createServices(
        this.ctx.storage,
        this.env,
        scheduler,
        {
          clef: () => this.clefRun(),
          neighbors: (memory, opts) => semanticNeighbors(this.services, this.env, memory, opts),
          ...(this.env.TALORYS_ENV === "development" ? { onAiCheck: (check) => console.info("memory.ai_check", JSON.stringify(check)) } : {}),
        },
        (work) => this.ctx.waitUntil(work),
        {
          scheduler: eventScheduler,
          aiProvider: () => this.aiProvider(),
          onNotificationsChanged: () => this.refreshUnread(),
        },
        {
          scheduler: fileScheduler,
          getConverter: () => {
            if (!(this.aiProvider() instanceof CloudflareWorkersAIProvider)) return null;
            return createWorkersAiConverter(this.env.AI);
          },
        },
      );
      migrate(this._services.db);
    }
    return this._services;
  }

  override async onStart(): Promise<void> {
    const services = this.services;
    services.pendingActions.recoverInterrupted();
    recoverInterruptedTurns(services);
    try {
      const { repaired } = await services.automations.reconcile({ automatic: true });
      if (repaired > 0) services.activity.record("automation.reconciled", `Recovered ${repaired} schedule(s) after restart`);
    } catch (error) {
      console.error("Schedule reconciliation failed", error);
    }
    try {
      const { recovered } = await services.eventDispatcher.reconcile();
      if (recovered > 0) services.activity.record("event.reconciled", `Recovered ${recovered} interrupted event(s) after restart`);
    } catch (error) {
      console.error("Event dispatcher reconciliation failed", error);
    }
    try {
      const { recovered } = await services.files.jobs.reconcileOnStart();
      if (recovered > 0) services.activity.record("file.jobs_reconciled", `Recovered ${recovered} interrupted file job(s) after restart`);
    } catch (error) {
      console.error("File jobs reconciliation failed", error);
    }
  }

  keepChatAlive(work: Promise<void>): void {
    this.ctx.waitUntil(work);
  }

  override async onRequest(request: Request): Promise<Response> {
    return api.fetch(request, { agent: this, env: this.env });
  }

  /**
   * Talorys has no sub-agents. Without this, the SDK forwards any `/sub/{class}/{name}/...`
   * request to a fresh facet with its own empty database, bypassing login rate limits.
   */
  override async onBeforeSubAgent(): Promise<Response> {
    return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
  }

  /** Chooses the AI provider. The mock is only used in local development or explicit demo mode. */
  aiProvider(): AIProvider | null {
    const settings = this.services.settings.get();
    if (settings.demoMode) return new MockAIProvider();
    if (this.env.TALORYS_ENV === "development" && this.env.TALORYS_MOCK_AI === "1") return new MockAIProvider();
    if (!this.env.AI) return null;
    return new CloudflareWorkersAIProvider(this.env.AI, settings.model);
  }

  /** Clef for the memory-history AI check: only with real Workers AI (not mock AI or demo mode). */
  clefRun(): ClefRun | null {
    if (!this.env.AI || !(this.aiProvider() instanceof CloudflareWorkersAIProvider)) return null;
    const ai = this.env.AI;
    return (request, signal) => ai.run(CLEF_MODEL, { ...request }, { signal });
  }

  runner(): AgentRunner {
    return new AgentRunner(
      this.services,
      this.aiProvider(),
      semanticExtensions(this.services, this.env, (work) => this.ctx.waitUntil(work)),
      [...webSearchTools(this.services.webSearch), ...this.services.mcp.chatTools()],
      { extraLocalTools: fileTools(this.services.files) },
    );
  }

  refreshUnread(): void {
    const unread = this.services.notifications.unreadCount();
    if (unread !== this.state.unread) this.setState({ unread });
  }

  /** One SDK interval shared by all automations, separate from their one-shot jobs. */
  async recoverAutomations(_payload: unknown, schedule: { id: string }): Promise<void> {
    await this.services.automations.recover(schedule.id);
  }

  /** Scheduled callback invoked by the Agents SDK (Durable Object alarm). */
  async runAutomation(payload: AutomationPayload, schedule: { id: string }): Promise<void> {
    try {
      await this.services.automations.fire(payload.automationId, schedule.id, async (a) => {
        try {
          return await this.executeAutomation(a);
        } catch (error) {
          this.notifyFailure(a, error);
          throw error;
        }
      });
    } finally {
      this.refreshUnread();
    }
  }

  /** Coalesced scheduled callback invoked by the Agents SDK for event batch processing. */
  async runEventDispatcher(_payload?: EventDispatcherPayload, schedule?: { id: string }): Promise<void> {
    await this.services.eventDispatcher.processBatch({ firedScheduleId: schedule?.id });
    this.refreshUnread();
  }

  /** Coalesced scheduled callback invoked by the Agents SDK for file processing, purge cleanup, and reconciliation. */
  async runFileJobs(_payload?: FileJobsPayload, schedule?: { id: string }): Promise<void> {
    await this.services.files.jobs.processBatch({ firedScheduleId: schedule?.id });
  }

  /**
   * Tells the owner a scheduled run failed. Only the first failure in a row, so a broken
   * routine on a short interval can't send a notification every time it runs.
   */
  private notifyFailure(a: Automation, error: unknown): void {
    const s = this.services;
    if (a.status === "failed" || !s.automationsRepo.get(a.id)) return;
    const reason = error instanceof Error ? error.message : String(error);
    s.notifications.create({
      title: a.name,
      body: `This automation failed: ${reason}\n\nYou won't be notified again until it succeeds. See Automations for details.`,
      automation_id: a.id,
    });
  }

  /** "Run now" from the UI: executes immediately without touching the schedule. */
  async runAutomationNow(id: string) {
    const run = await this.services.automations.runNow(id, (a) => this.executeAutomation(a));
    this.refreshUnread();
    return run;
  }

  private async executeAutomation(a: Automation): Promise<{ status: "success" | "skipped"; result: string }> {
    const s = this.services;
    const settings = s.settings.get();
    switch (a.kind) {
      case "reminder": {
        // Simple reminders never use AI.
        s.notifications.create({ title: "Reminder", body: a.message || a.name, automation_id: a.id });
        return { status: "success", result: "Reminder delivered" };
      }
      case "task_digest": {
        const at = new Date();
        const bounds = { now: at.toISOString(), nextDay: localDayBounds(settings.timezone, at).end };
        const counts = s.tasks.counts(bounds);
        // Limit each preview independently so overdue tasks cannot crowd out today's work.
        const section = (category: "overdue" | "today", label: string) => {
          const total = counts[category];
          if (!total) return "";
          const tasks = s.tasks.listCategory(category, bounds, 20);
          const preview = total > tasks.length ? ` (showing ${tasks.length})` : "";
          const lines = tasks.map((t) =>
            `- ${t.title}${t.due_at ? ` (due ${formatLocal(t.due_at, settings.timezone)})` : ""}${t.priority === "high" || t.priority === "urgent" ? ` · ${t.priority}` : ""}`,
          );
          return `**${label} (${total})**${preview}\n${lines.join("\n")}`;
        };
        const parts = [
          section("overdue", "Overdue"),
          section("today", "Due today"),
          `${counts.open} open task(s) in total.`,
        ].filter(Boolean);
        if (a.message) parts.unshift(a.message);
        s.notifications.create({ title: a.name, body: parts.join("\n\n"), automation_id: a.id });
        return { status: "success", result: `${counts.overdue} overdue, ${counts.today} due today` };
      }
      case "agent_prompt": {
        if (!s.usage.canRunScheduledAi(settings.limits)) return skipForBudget(s, a);
        let text: string;
        try {
          text = await this.runner().runScheduledPrompt(a.message);
        } catch (error) {
          // The budget ran out while this run waited (another run or chat took the last request).
          if (error instanceof AppError && error.code === "AI_LIMIT_REACHED") return skipForBudget(s, a);
          throw error;
        }
        s.notifications.create({ title: a.name, body: text, automation_id: a.id });
        return { status: "success", result: text };
      }
    }
  }
}

function skipForBudget(s: Services, a: Automation): { status: "skipped"; result: string } {
  s.notifications.create({
    title: a.name,
    body: "Skipped: the daily budget for scheduled AI runs was reached. Adjust it in Settings → AI.",
    automation_id: a.id,
  });
  return { status: "skipped", result: "Scheduled AI budget reached" };
}
