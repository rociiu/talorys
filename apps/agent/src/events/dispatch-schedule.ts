import type { DispatcherDeps } from "./dispatcher";

const DISPATCHER_SCHEDULE_KEY = "events.dispatcher_schedule";
const MIN_SCHEDULE_DELAY_MS = 200;

interface StoredSchedule {
  id: string;
  at: number;
  generation: number;
}

/** One serialized alarm coordinator per dispatcher. */
export class DispatchSchedule {
  private scheduleChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: Pick<DispatcherDeps, "settings" | "scheduler" | "events">) {}

  async isReplaced(id: string): Promise<boolean> {
    const stored = this.deps.settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
    if (!stored || stored.id === id) return false;
    return this.deps.scheduler.exists(stored.id).catch(() => false);
  }

  /** Serializes a scheduling operation on the coordinator chain. */
  private enqueueScheduleOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.scheduleChain.then(op, op);
    this.scheduleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  ensureScheduled(at = new Date(Date.now() + 500)): Promise<string> {
    return this.enqueueScheduleOp(() => this.arm(at.getTime()));
  }

  private async arm(at: number): Promise<string> {
    const target = Math.max(Date.now() + MIN_SCHEDULE_DELAY_MS, at);
    const { settings, scheduler } = this.deps;
    const stored = settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
    const alive = stored && await scheduler.exists(stored.id).catch(() => false);
    if (alive && stored.at <= target + 250) return stored.id;

    // Install the replacement before retiring an existing alarm.
    const id = await scheduler.schedule(new Date(target));
    settings.setJson(DISPATCHER_SCHEDULE_KEY, {
      id, at: target, generation: (stored?.generation ?? 0) + 1,
    } satisfies StoredSchedule);
    if (alive && stored.id !== id) await scheduler.cancel(stored.id).catch(() => undefined);
    return id;
  }

  reconcile(firedScheduleId?: string): Promise<boolean> {
    return this.enqueueScheduleOp(async () => {
      const { settings, events, scheduler } = this.deps;
      const stored = settings.getJson<StoredSchedule>(DISPATCHER_SCHEDULE_KEY);
      if (stored && firedScheduleId === stored.id) settings.delete(DISPATCHER_SCHEDULE_KEY);
      const nextDue = events.nextDueAt();
      if (!nextDue) {
        if (stored && stored.id !== firedScheduleId) {
          await scheduler.cancel(stored.id).catch(() => undefined);
          settings.delete(DISPATCHER_SCHEDULE_KEY);
        }
        return false;
      }
      await this.arm(Date.parse(nextDue));
      events.markScheduled();
      return true;
    });
  }
}
