import { type Automation, type AutomationKind, type AutomationRun, type ScheduleSpec, computeNextRun, scheduleSpecSchema } from "@talorys/shared";
import type { AutomationRepository } from "../db/repositories/automations";
import type { SettingsService } from "../services/settings";
import type { ActivityLog } from "../services/usage";
import { AutomationWatch } from "./automation-watch";
import { ValidationError } from "../api/errors";

/**
 * Bridge to the Agents SDK scheduler (Durable Object alarms). Each enabled
 * automation has at most one authoritative one-shot SDK schedule for its next run;
 * after it fires we compute the following occurrence in the owner's timezone.
 * This keeps wall-clock rules correct across DST and timezone changes.
 */
export interface Scheduler {
  /** Idempotent, recurring SDK callback. Test-only schedulers may omit it. */
  watch?(seconds: number): Promise<string>;
  defer?(callback: () => Promise<void>, delayMs: number): void;
  schedule(at: Date, automationId: string): Promise<string>;
  cancel(scheduleId: string): Promise<void>;
  exists(scheduleId: string): Promise<boolean>;
}

export type AutomationExecutor = (automation: Automation) => Promise<{ status: "success" | "skipped"; result: string }>;

/** A run that was missed (e.g. during an outage) by less than this is executed once on recovery. */
const MAX_CATCH_UP_MS = 24 * 3600_000;

const retryKey = (id: string) => `automation.retry.${id}`;
const RETRY_COOLDOWN_MS = 60_000;

export class AutomationService {
  private readonly watch: AutomationWatch;
  // Tokens live only for the duration of an SDK operation. A new decision
  // revokes the old token even if the new slot has exactly the same timestamp.
  private readonly operations = new Map<string, symbol>();
  /** Automations executing in this instance; a run row left "running" without one was interrupted. */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly repo: AutomationRepository,
    private readonly settings: SettingsService,
    private readonly activity: ActivityLog,
    private readonly scheduler: Scheduler,
  ) {
    this.watch = new AutomationWatch(scheduler, () => repo.hasEnabled(), async () => {
      await this.reconcile({ automatic: true, pendingOnly: true });
    });
  }

  recover(watchId: string): Promise<void> {
    return this.watch.tick(watchId);
  }

  private tz(): string {
    return this.settings.get().timezone;
  }

  list(): Automation[] {
    return this.repo.list();
  }

  get(id: string): Automation | null {
    return this.repo.get(id);
  }

  validateCreate(input: { kind: AutomationKind; message: string; schedule: ScheduleSpec }): { schedule: ScheduleSpec; first: Date } {
    const schedule = scheduleSpecSchema.parse(input.schedule);
    if ((input.kind === "reminder" || input.kind === "agent_prompt") && !input.message.trim()) {
      throw new ValidationError(
        input.kind === "reminder" ? "A reminder needs a message." : "An AI automation needs a prompt.",
        undefined,
        input.kind === "reminder" ? "REMINDER_MESSAGE_REQUIRED" : "AUTOMATION_PROMPT_REQUIRED",
      );
    }
    const first = computeNextRun(schedule, this.tz(), new Date());
    if (!first) throw new ValidationError("That time is in the past. Choose a future time.", undefined, "SCHEDULE_TIME_IN_PAST");
    return { schedule, first };
  }

  async create(input: { name: string; kind: AutomationKind; message: string; schedule: ScheduleSpec; enabled: boolean }): Promise<Automation> {
    const { schedule, first } = this.validateCreate(input);
    const automation = this.repo.create({ ...input, schedule });
    this.activity.record("automation.created", `Created automation “${automation.name}”`);
    return automation.enabled ? this.replace(automation, first) : automation;
  }

  async update(
    id: string,
    patch: { name?: string; message?: string; schedule?: ScheduleSpec; enabled?: boolean },
  ): Promise<Automation> {
    const existing = this.repo.require(id);
    if (patch.message !== undefined && (existing.kind === "reminder" || existing.kind === "agent_prompt") && !patch.message.trim()) {
      throw new ValidationError(
        existing.kind === "reminder" ? "A reminder needs a message." : "An AI automation needs a prompt.",
        undefined,
        existing.kind === "reminder" ? "REMINDER_MESSAGE_REQUIRED" : "AUTOMATION_PROMPT_REQUIRED",
      );
    }
    const timingChanged = patch.schedule !== undefined || (patch.enabled !== undefined && patch.enabled !== existing.enabled);
    const schedule = patch.schedule ? scheduleSpecSchema.parse(patch.schedule) : existing.schedule;
    const needsSlot = timingChanged && (patch.enabled ?? existing.enabled);
    const slot = needsSlot ? computeNextRun(schedule, this.tz(), new Date()) : null;
    if (needsSlot && !slot) {
      throw new ValidationError("That time is in the past. Choose a future time.", undefined, "SCHEDULE_TIME_IN_PAST");
    }
    const next = this.repo.update(id, {
      name: patch.name,
      message: patch.message,
      schedule,
      enabled: patch.enabled,
    });
    if (!timingChanged) return next;
    return this.replace(next, slot);
  }

  async delete(id: string): Promise<void> {
    const existing = this.repo.require(id);
    this.invalidate(id);
    this.repo.delete(id);
    this.activity.record("automation.deleted", `Deleted automation “${existing.name}”`);
    await this.cancel(existing.schedule_id);
  }

  private invalidate(id: string): void {
    this.operations.delete(id);
    this.settings.delete(retryKey(id));
  }

  private async cancel(id: string | null): Promise<void> {
    if (!id) return;
    try {
      await this.scheduler.cancel(id);
    } catch (error) {
      // Detachment always precedes cancellation. A surviving callback has no authority.
      console.error("Could not cancel obsolete automation alarm", id, error);
    }
  }

  /** Revoke all former slots synchronously before yielding to the first SDK operation. */
  async rearmAll({ pausedOnly = false } = {}): Promise<void> {
    const tz = this.tz();
    const now = new Date();
    const targets = this.repo.list().filter((a) =>
      a.enabled ? !pausedOnly : a.schedule_id || a.next_run || a.status === "scheduled",
    );
    const changes = targets.map((a) => {
      const next = a.enabled ? computeNextRun(a.schedule, tz, now) : null;
      if (a.enabled && !next) this.activity.record("automation.paused", `Paused “${a.name}”: its time has passed before it ran`);
      return this.replace(a, next);
    });
    const results = await Promise.allSettled(changes);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private async replace(a: Automation, next: Date | null): Promise<Automation> {
    this.invalidate(a.id);
    const intent = this.repo.update(a.id, {
      enabled: !!next, status: next ? "scheduled" : "paused",
      next_run: next?.toISOString() ?? null, schedule_id: null,
    });
    const [, registration] = await Promise.allSettled([this.cancel(a.schedule_id), next ? this.register(intent) : undefined]);
    if (registration.status === "rejected") throw registration.reason;
    return this.repo.get(a.id) ?? intent;
  }

  private async register(intent: Automation): Promise<boolean> {
    const { id, next_run } = intent;
    if (!next_run) return false;
    const token = Symbol();
    this.operations.set(id, token);
    const owns = () => {
      if (this.operations.get(id) !== token) return false;
      const current = this.repo.get(id);
      return current?.enabled && !current.schedule_id && current.next_run === next_run;
    };
    try {
      await this.watch.ensure();
      if (!owns()) return false;
      const slot = Date.parse(next_run);
      const at = slot <= Date.now() ? Date.now() + 1000 : slot;
      const scheduleId = await this.scheduler.schedule(new Date(at), id);
      if (!owns()) {
        await this.cancel(scheduleId);
        return false;
      }
      this.repo.update(id, { schedule_id: scheduleId });
      this.settings.delete(retryKey(id));
      return true;
    } catch (error) {
      if (!owns()) return false;
      // Persist only the cooldown. The enabled row with no schedule_id IS
      // the work queue, including if the process dies before this write.
      this.settings.setJson(retryKey(id), Date.now() + RETRY_COOLDOWN_MS);
      throw error;
    } finally {
      if (this.operations.get(id) === token) this.operations.delete(id);
    }
  }

  /** A callback can only claim the exact ID currently attached to the row. */
  async fire(automationId: string, scheduleId: string, execute: AutomationExecutor): Promise<void> {
    const a = this.repo.get(automationId);
    if (!a?.enabled || a.schedule_id !== scheduleId || a.status === "running") return;
    this.invalidate(a.id);
    const run = this.repo.startRun(a);
    const busy = this.inFlight.has(a.id);
    if (!busy) this.repo.update(a.id, { status: "running" });
    const outcome = busy
      ? { status: "skipped" as const, result: "Skipped because a manual run was in progress.", error: null }
      : await this.execute(a, execute);

    // The receipt and advancement of the claimed slot commit together. No
    // transaction spans the executor or the asynchronous alarm registration.
    const intent = this.repo.transaction(() => {
      this.repo.finishRun(run.id, outcome.status, outcome.result, outcome.error);
      if (outcome.error) this.activity.record("automation.failed", `Automation “${a.name}” failed: ${outcome.error}`);
      const current = this.repo.get(a.id);
      if (!current) return;
      const receipt = busy ? {} : {
        last_run: new Date().toISOString(), last_result: outcome.result,
        last_error: outcome.error, run_count: current.run_count + 1,
      };
      if (!current.enabled || current.schedule_id !== scheduleId) {
        if (!busy) this.repo.update(a.id, receipt);
        return;
      }
      const parsed = a.next_run ? Date.parse(a.next_run) : 0;
      const after = new Date(Number.isFinite(parsed) ? Math.max(Date.now(), parsed) : Date.now());
      const next = computeNextRun(current.schedule, this.tz(), after);
      const failed = busy ? current.status === "failed" : outcome.status === "error";
      return this.repo.update(a.id, {
        ...receipt, schedule_id: null, next_run: next?.toISOString() ?? null,
        enabled: !!next, status: !next ? "completed" : failed ? "failed" : "scheduled",
      });
    });
    this.repo.pruneRuns();
    if (intent?.enabled) await this.register(intent);
  }

  /**
   * Runs an automation immediately, outside its schedule. The next scheduled
   * run is left untouched.
   */
  async runNow(id: string, execute: AutomationExecutor): Promise<AutomationRun> {
    const automation = this.repo.require(id);
    if (automation.status === "running" || this.inFlight.has(id)) {
      throw new ValidationError("This automation is already running.", undefined, "AUTOMATION_ALREADY_RUNNING");
    }
    const run = this.repo.startRun(automation);
    const { status, result: lastResult, error: lastError } = await this.execute(automation, execute);
    this.repo.finishRun(run.id, status, lastResult, lastError);
    if (lastError) this.activity.record("automation.failed", `Automation “${automation.name}” failed: ${lastError}`);
    this.repo.pruneRuns();
    const current = this.repo.get(id);
    if (current) {
      this.repo.update(id, {
        last_run: new Date().toISOString(),
        last_result: lastResult,
        last_error: lastError,
        run_count: current.run_count + 1,
        // A successful manual run clears a previous failure badge.
        ...(!lastError && current.status === "failed" && current.enabled ? { status: "scheduled" as const } : {}),
      });
    }
    return this.repo.getRun(run.id) ?? run;
  }

  private async execute(automation: Automation, execute: AutomationExecutor) {
    this.inFlight.add(automation.id);
    try {
      const outcome = await execute(automation);
      return { status: outcome.status, result: outcome.result.slice(0, 2000), error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "error" as const, result: null, error: message };
    } finally {
      this.inFlight.delete(automation.id);
    }
  }

  /** Startup and the shared interval use the same durable recovery path. */
  async reconcile({ automatic = false, pendingOnly = false } = {}): Promise<{ repaired: number }> {
    let repaired = 0;
    this.repo.closeInterruptedRuns([...this.inFlight]);
    await this.watch.ensure();
    const ids = this.repo.recoveryIds(pendingOnly);
    const queue = ids.values();
    // A slow SDK operation should not hold up unrelated repairs. Workers
    // share one iterator and claim each ID synchronously before awaiting.
    const worker = async () => {
      for (const id of queue) {
        const a = this.repo.get(id);
        if (!a?.enabled || this.operations.has(id) || this.inFlight.has(id)) continue;
        if (automatic && (this.settings.getJson<number>(retryKey(id)) ?? 0) > Date.now()) continue;
        try {
          if (await this.repair(a)) repaired++;
        } catch (error) {
          console.error("Automation registration repair failed", id, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    return { repaired };
  }

  private async repair(snapshot: Automation): Promise<boolean> {
    let a = snapshot;
    const { id, schedule_id } = a;
    if (schedule_id && a.status !== "running") {
      const token = Symbol();
      this.operations.set(id, token);
      try {
        const alive = await this.scheduler.exists(schedule_id);
        if (alive || this.operations.get(id) !== token || this.inFlight.has(id)) return false;
        const current = this.repo.get(id);
        if (!current?.enabled || current.schedule_id !== schedule_id || current.status === "running") return false;
        // A manual run can change the failure badge without replacing the slot.
        a = current;
      } finally {
        if (this.operations.get(id) === token) this.operations.delete(id);
      }
    }

    const now = Date.now();
    const slot = a.next_run ? Date.parse(a.next_run) : NaN;
    // Keep the original timestamp even when the SDK needs a short catch-up delay.
    const next = now - slot < MAX_CATCH_UP_MS ? new Date(slot) : computeNextRun(a.schedule, this.tz(), new Date(now));
    if (!next) {
      this.invalidate(id);
      this.repo.update(id, { enabled: false, status: "completed", next_run: null, schedule_id: null });
      await this.cancel(schedule_id);
      return true;
    }
    const intent = schedule_id || a.next_run !== next.toISOString() || a.status === "running"
      ? this.repo.update(id, {
        status: a.status === "failed" ? "failed" : "scheduled", next_run: next.toISOString(), schedule_id: null,
      })
      : a;
    const [, registration] = await Promise.allSettled([this.cancel(schedule_id), this.register(intent)]);
    if (registration.status === "rejected") throw registration.reason;
    return registration.value;
  }
}
