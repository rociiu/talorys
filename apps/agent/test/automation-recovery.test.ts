import { expect, it, vi } from "vitest";
import { computeNextRun, type Automation } from "@talorys/shared";
import { AutomationService, type Scheduler } from "../src/agent/scheduling";
import type { Services } from "../src/services/container";
import { inAgent } from "./helpers";

const reminder = {
  name: "Stretch", message: "Stand up", enabled: true, kind: "reminder",
  schedule: { type: "interval", minutes: 15 },
} as const;

function barrier() {
  let signal!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { signal = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, wait: async () => { signal(); await released; } };
}

class Alarms implements Scheduler {
  readonly jobs = new Map<string, { at: number; owner: string }>();
  readonly attempts: string[] = [];
  readonly failures = new Set<string>();
  readonly timers: { delay: number; run: () => Promise<void> }[] = [];
  readonly cancelled: string[] = [];
  interval = 0;
  installations = 0;
  failWatch = false;
  failCancel = false;
  probe?: ReturnType<typeof barrier>;
  registration?: ReturnType<typeof barrier>;
  cancellation?: ReturnType<typeof barrier>;

  async watch(seconds: number) {
    this.installations++;
    if (this.failWatch) throw new Error("watch unavailable");
    this.interval = seconds * 1000;
    return "watch";
  }

  defer = (run: () => Promise<void>, delay: number) => { this.timers.push({ run, delay }); };

  async tick(service: AutomationService) {
    expect(this.interval).toBe(300_000);
    vi.setSystemTime(Date.now() + this.interval);
    await service.recover("watch");
  }

  async schedule(at: Date, owner: string) {
    this.attempts.push(owner);
    if (this.failures.has(owner)) throw new Error("registration unavailable");
    const id = crypto.randomUUID();
    this.jobs.set(id, { at: at.getTime(), owner });
    const gate = this.registration;
    this.registration = undefined;
    if (gate) await gate.wait();
    return id;
  }

  async exists(id: string) {
    const alive = this.jobs.has(id);
    const gate = this.probe;
    this.probe = undefined;
    if (gate) await gate.wait();
    return alive;
  }

  async cancel(id: string) {
    this.cancelled.push(id);
    const gate = this.cancellation;
    this.cancellation = undefined;
    if (gate) await gate.wait();
    if (this.failCancel) throw new Error("cancel unavailable");
    this.jobs.delete(id);
  }
}

function harness(test: (s: Services, alarms: Alarms, service: AutomationService) => Promise<void>) {
  return inAgent(async ({ services: s }) => {
    const alarms = new Alarms();
    const service = new AutomationService(s.automationsRepo, s.settings, s.activity, alarms);
    const timezone = s.settings.get().timezone;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T12:00:00Z"));
    try {
      await test(s, alarms, service);
    } finally {
      vi.useRealTimers();
      alarms.failCancel = false;
      for (const a of service.list()) await service.delete(a.id);
      s.settings.update({ timezone });
    }
  });
}

async function failAfterRun(s: Services, alarms: Alarms, service: AutomationService, a: Automation) {
  s.automationsRepo.update(a.id, { next_run: new Date().toISOString() });
  alarms.jobs.delete(a.schedule_id!);
  alarms.failures.add(a.id);
  await expect(service.fire(a.id, a.schedule_id!, async () => ({ status: "success", result: "done" })))
    .rejects.toThrow("registration unavailable");
  expect(service.get(a.id)).toMatchObject({ enabled: true, run_count: 1, schedule_id: null, last_result: "done" });
}

it("pre-arms one interval, retries independently, and never replays completed slots", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    const b = await service.create(reminder);
    expect(alarms.installations).toBe(1);
    await failAfterRun(s, alarms, service, a);
    await failAfterRun(s, alarms, service, b);
    const intended = service.get(a.id)!.next_run;
    const before = alarms.attempts.length;
    await service.recover("watch");
    expect(alarms.attempts).toHaveLength(before); // durable cooldown
    alarms.failures.delete(b.id);
    await alarms.tick(service);
    expect(service.get(b.id)?.schedule_id).toBeTruthy();
    await alarms.tick(service);
    expect(service.get(a.id)?.schedule_id).toBeNull();
    expect(alarms.attempts).toHaveLength(before + 3);
    alarms.failures.clear();
    await alarms.tick(service);
    const recovered = service.get(a.id)!;
    expect(recovered.next_run).toBe(intended);
    expect(alarms.jobs.get(recovered.schedule_id!)?.at).toBe(Date.now() + 1000);
    await service.fire(a.id, a.schedule_id!, async () => { throw new Error("stale"); });
    expect(s.automationsRepo.runs({ automationId: a.id })).toHaveLength(1);
    expect(alarms.jobs.size).toBe(2);
  }));

it("backs off a failed watchdog bootstrap with one capped timer and repairs without a restart", () =>
  harness(async (s, alarms, service) => {
    alarms.failWatch = true;
    const a = await service.create(reminder);
    await failAfterRun(s, alarms, service, a);
    const intended = service.get(a.id)!.next_run;
    for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
      expect(alarms.timers).toHaveLength(1);
      const timer = alarms.timers.shift()!;
      expect(timer.delay).toBe(delay);
      vi.setSystemTime(Date.now() + delay);
      if (delay === 300000 && alarms.installations === 8) {
        alarms.failWatch = false;
        alarms.failures.clear();
      }
      await timer.run();
    }
    expect(alarms.timers).toHaveLength(0);
    expect(alarms.jobs.size).toBe(1);
    expect(service.get(a.id)).toMatchObject({ next_run: intended, run_count: 1 });
  }));

it("rebuilds recovery after eviction while respecting persisted retry timing", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    await failAfterRun(s, alarms, service, a);
    const next = service.get(a.id)!.next_run!;
    alarms.failures.clear();
    const restarted = new AutomationService(s.automationsRepo, s.settings, s.activity, alarms);
    await restarted.reconcile({ automatic: true });
    expect(alarms.jobs.size).toBe(0);
    await alarms.tick(restarted);
    expect(alarms.jobs.get(restarted.get(a.id)!.schedule_id!)?.at).toBe(Date.parse(next));
    expect(restarted.get(a.id)?.run_count).toBe(1);
  }));

it.each(["pause", "delete", "reschedule"] as const)("rejects a stale existence probe after %s", (change) =>
  harness(async (_, alarms, service) => {
    const a = await service.create(reminder);
    alarms.jobs.clear();
    const gate = alarms.probe = barrier();
    const repairing = service.reconcile();
    await gate.entered;
    if (change === "delete") await service.delete(a.id);
    else await service.update(a.id, change === "pause" ? { enabled: false } : { schedule: reminder.schedule });
    const winner = service.get(a.id);
    gate.release();
    await repairing;
    expect(service.get(a.id)).toEqual(winner);
    expect(alarms.jobs.size).toBe(change === "reschedule" ? 1 : 0);
    expect(alarms.cancelled).toEqual([a.schedule_id]);
  }));

it.each(["pause", "delete", "reschedule", "timezone"] as const)("detaches a late recovery registration after %s", (change) =>
  harness(async (s, alarms, service) => {
    const a = await service.create({ ...reminder, schedule: { type: "daily", time: "18:00" } });
    await failAfterRun(s, alarms, service, a);
    alarms.failures.clear();
    const gate = alarms.registration = barrier();
    const repair = alarms.tick(service);
    await gate.entered;
    const obsolete = [...alarms.jobs.keys()][0]!;
    if (change === "delete") await service.delete(a.id);
    if (change === "pause") await service.update(a.id, { enabled: false });
    if (change === "reschedule") await service.update(a.id, { schedule: a.schedule }); // same timestamp
    if (change === "timezone") {
      s.settings.update({ timezone: "Asia/Tokyo" });
      await service.rearmAll();
      expect(service.get(a.id)?.next_run).toBe(computeNextRun(a.schedule, "Asia/Tokyo", new Date())!.toISOString());
    }
    const winner = service.get(a.id);
    gate.release();
    await repair;
    expect(alarms.cancelled).toContain(obsolete);
    expect(alarms.jobs.has(obsolete)).toBe(false);
    const attempts = alarms.attempts.length;
    await alarms.tick(service);
    expect(alarms.attempts).toHaveLength(attempts);
    expect(service.get(a.id)).toEqual(winner);
    expect(alarms.jobs.size).toBe(winner?.enabled ? 1 : 0);
  }));

it("coalesces overlapping repair of a missed occurrence and fences duplicate callbacks", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    alarms.jobs.clear();
    const missed = new Date(Date.now() - 3000).toISOString();
    s.automationsRepo.update(a.id, { next_run: missed });
    const gate = alarms.registration = barrier();
    const first = service.reconcile();
    await gate.entered;
    await service.reconcile();
    gate.release();
    await first;
    const current = service.get(a.id)!;
    expect(current.next_run).toBe(missed);
    expect(alarms.jobs.size).toBe(1);
    const action = vi.fn(async () => ({ status: "success" as const, result: "once" }));
    await service.fire(a.id, current.schedule_id!, action);
    await service.fire(a.id, current.schedule_id!, action);
    expect(action).toHaveBeenCalledTimes(1);
  }));

it("ignores an obsolete alarm even when cancellation fails during a replacement", () =>
  harness(async (_, alarms, service) => {
    const a = await service.create(reminder);
    const gate = alarms.cancellation = barrier();
    alarms.failCancel = true;
    const pause = service.update(a.id, { enabled: false });
    await gate.entered;
    const winner = await service.update(a.id, { enabled: true });
    const action = vi.fn(async () => ({ status: "success" as const, result: "obsolete" }));
    await service.fire(a.id, a.schedule_id!, action);
    gate.release();
    await pause;
    expect(action).not.toHaveBeenCalled();
    expect(service.get(a.id)).toEqual(winner);
    expect(alarms.jobs.has(winner.schedule_id!)).toBe(true);
  }));

it("preserves the 24 hour cutoff and never retries completed one-offs", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create({ ...reminder, schedule: { type: "once", at: "2030-01-01T12:05" } });
    const b = await service.create(reminder);
    alarms.jobs.clear();
    vi.setSystemTime(new Date("2030-01-02T12:15:00Z"));
    await service.reconcile();
    expect(service.get(a.id)).toMatchObject({ status: "completed", enabled: false });
    expect(service.get(b.id)?.next_run).toBe("2030-01-02T12:30:00.000Z");
    expect(s.automationsRepo.runs({ automationId: b.id })).toHaveLength(0);
    expect(alarms.jobs.size).toBe(1);
  }));

it("drives registration repair from the real local SDK interval without a restart", async () => {
  await inAgent(async (agent) => {
    const s = agent.services;
    const a = await s.automations.create(reminder);
    const b = await s.automations.create(reminder);
    const watches = (await agent.listSchedules()).filter((job) => job.callback === "recoverAutomations");
    expect(watches).toHaveLength(1);
    const schedule = vi.spyOn(agent, "schedule");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await agent.cancelSchedule(a.schedule_id!);
      s.automationsRepo.update(a.id, { next_run: new Date().toISOString() });
      schedule.mockRejectedValueOnce(new Error("one-shot registration failed"));
      const action = vi.fn(async () => ({ status: "success" as const, result: "done" }));
      await expect(s.automations.fire(a.id, a.schedule_id!, action)).rejects.toThrow("one-shot registration failed");
      const pending = s.automationsRepo.require(a.id);
      expect(pending.schedule_id).toBeNull();
      vi.setSystemTime(Date.now() + 301_000);
      await agent.alarm();
      const recovered = s.automationsRepo.require(a.id);
      expect(recovered.schedule_id).toBeTruthy();
      expect(recovered.next_run).toBe(pending.next_run);
      expect(await agent.getScheduleById(recovered.schedule_id!)).toBeDefined();
      expect(await agent.getScheduleById(b.schedule_id!)).toBeDefined();
      expect(await agent.getScheduleById(watches[0]!.id)).toBeDefined();
      expect(action).toHaveBeenCalledTimes(1);
      expect(s.automationsRepo.runs({ automationId: a.id })).toHaveLength(1);
    } finally {
      schedule.mockRestore();
      await s.automations.delete(a.id);
      await s.automations.delete(b.id);
      vi.useRealTimers();
    }
  });
});

it("does not rearm an active execution, and closes an abandoned run on restart", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    const executor = barrier();
    const firing = service.fire(a.id, a.schedule_id!, async () => {
      await executor.wait();
      return { status: "success", result: "finished" };
    });
    await executor.entered;
    await service.reconcile();
    expect(s.automationsRepo.runs({ automationId: a.id })[0]?.status).toBe("running");
    expect(service.get(a.id)?.schedule_id).toBe(a.schedule_id);
    executor.release();
    await firing;
    const current = s.automationsRepo.require(a.id);
    const run = s.automationsRepo.startRun(current);
    s.automationsRepo.update(a.id, { status: "running", next_run: new Date(Date.now() - 1000).toISOString() });
    const restarted = new AutomationService(s.automationsRepo, s.settings, s.activity, alarms);
    await restarted.reconcile({ automatic: true });
    expect(s.automationsRepo.getRun(run.id)?.status).toBe("error");
    expect(restarted.get(a.id)?.schedule_id).not.toBe(current.schedule_id);
    expect(alarms.cancelled).toContain(current.schedule_id);
    expect(restarted.get(a.id)?.run_count).toBe(1);
  }));

it("waits for interval retirement before installing the next one", () =>
  harness(async (_, alarms, service) => {
    const a = await service.create(reminder);
    await service.delete(a.id);
    const gate = alarms.cancellation = barrier();
    const retiring = alarms.tick(service);
    await gate.entered;
    const creating = service.create(reminder);
    expect(alarms.installations).toBe(1);
    gate.release();
    await retiring;
    const b = await creating;
    expect(alarms.installations).toBe(2);
    expect(alarms.jobs.has(b.schedule_id!)).toBe(true);
  }));

it("does not restore a failure badge cleared by a manual run during a probe", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    s.automationsRepo.update(a.id, { status: "failed", last_error: "old failure" });
    alarms.jobs.clear();
    const gate = alarms.probe = barrier();
    const probing = service.reconcile();
    await gate.entered;
    await service.runNow(a.id, async () => ({ status: "success", result: "manual" }));
    gate.release();
    await probing;
    expect(service.get(a.id)).toMatchObject({ status: "scheduled", last_error: null, last_result: "manual", run_count: 1 });
  }));

it("updates unread notifications even when next-occurrence registration fails", async () => {
  await inAgent(async (agent) => {
    const s = agent.services;
    const before = s.notifications.unreadCount();
    const a = await s.automations.create(reminder);
    const schedule = vi.spyOn(agent, "schedule");
    try {
      schedule.mockRejectedValueOnce(new Error("next slot unavailable"));
      await expect(agent.runAutomation({ automationId: a.id }, { id: a.schedule_id! }))
        .rejects.toThrow("next slot unavailable");
      expect(s.notifications.unreadCount()).toBe(before + 1);
      expect(agent.state.unread).toBe(before + 1);
    } finally {
      schedule.mockRestore();
      await s.automations.delete(a.id);
      s.notifications.markRead();
      agent.refreshUnread();
    }
  });
});

it("reports zero repairs when superseded, clears retry keys, and closes abandoned runs on watchdog ticks", () =>
  harness(async (s, alarms, service) => {
    const a = await service.create(reminder);
    await failAfterRun(s, alarms, service, a);
    expect(s.settings.getJson<number>(`automation.retry.${a.id}`)).toBeTypeOf("number");
    alarms.failures.clear();
    const gate = alarms.registration = barrier();
    const repairing = service.reconcile();
    await gate.entered;
    await service.update(a.id, { enabled: false });
    expect(s.settings.getJson<number>(`automation.retry.${a.id}`)).toBeNull();
    gate.release();
    expect(await repairing).toEqual({ repaired: 0 });

    const b = await service.create(reminder);
    const orphan = s.automationsRepo.startRun(b);
    s.automationsRepo.update(b.id, { status: "running", next_run: new Date(Date.now() - 1000).toISOString() });
    const restarted = new AutomationService(s.automationsRepo, s.settings, s.activity, alarms);
    await restarted.recover("watch");
    expect(s.automationsRepo.getRun(orphan.id)?.status).toBe("error");
    expect(restarted.get(b.id)?.status).toBe("scheduled");
    expect(restarted.get(b.id)?.schedule_id).toBeTruthy();
  }));

it("resets bootstrap backoff when idle, adopts a live interval on tick, and retires duplicate intervals", () =>
  harness(async (_, alarms, service) => {
    alarms.failWatch = true;
    const a = await service.create(reminder);
    expect(alarms.timers.map((t) => t.delay)).toEqual([5000]);
    await alarms.timers.shift()!.run();
    expect(alarms.timers.map((t) => t.delay)).toEqual([10000]);
    await service.delete(a.id);
    await alarms.timers.shift()!.run();
    expect(alarms.timers).toHaveLength(0);

    // After going idle, the next failed watch install starts from 5s again.
    const b = await service.create(reminder);
    expect(alarms.timers.map((t) => t.delay)).toEqual([5000]);
    alarms.failWatch = false;
    // A live interval tick adopts the running watch ID so the next timer does not reinstall.
    await service.recover("watch-live");
    await alarms.timers.shift()!.run();
    expect(alarms.installations).toBe(3);

    // An obsolete duplicate interval ID is retired on its next tick.
    await service.recover("watch-stale");
    expect(alarms.cancelled).toContain("watch-stale");
    await service.delete(b.id);
  }));
