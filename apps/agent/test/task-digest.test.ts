import { expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Env } from "../src/env";
import type { TalorysAgent } from "../src/agent/talorys-agent";

it.each([
  { overdue: 19, today: 1, upcoming: 181 },
  { overdue: 20, today: 1, upcoming: 0 },
  { overdue: 21, today: 21, upcoming: 159 },
])("counts all tasks and limits digest sections independently ($overdue overdue, $today today)", async ({ overdue, today, upcoming }) => {
  // Each digest counts every task in its database.
  const stub = await getAgentByName((env as unknown as Env).TalorysAgent, `digest-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (agent: TalorysAgent) => {
    const s = agent.services;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    try {
      s.settings.update({ timezone: "UTC" });
      s.db.transaction(() => {
        for (let i = 0; i < overdue; i++) s.tasks.create({ title: `Late ${i}`, due_at: "2026-06-15T11:00:00.000Z" });
        for (let i = 0; i < today; i++) s.tasks.create({ title: `Today ${i}`, due_at: "2026-06-15T13:00:00.000Z" });
        for (let i = 0; i < upcoming; i++) s.tasks.create({ title: `Future ${i}`, due_at: "2026-06-16T00:00:00.000Z" });
        s.tasks.create({ title: "Finished", status: "done", due_at: "2026-06-15T11:00:00.000Z" });
      });
      const digest = await s.automations.create({
        name: "Digest", kind: "task_digest", message: "Daily summary", schedule: { type: "daily", time: "09:00" }, enabled: false,
      });
      const run = await agent.runAutomationNow(digest.id);
      const body = s.notifications.list().find((n) => n.automation_id === digest.id)!.body;
      expect(run.result).toBe(`${overdue} overdue, ${today} due today`);
      expect(body).toContain("Daily summary");
      expect(body).toContain(`**Overdue (${overdue})**`);
      expect(body).toContain(`**Due today (${today})**`);
      expect(body.match(/^- Late /gm)).toHaveLength(Math.min(overdue, 20));
      expect(body.match(/^- Today /gm)).toHaveLength(Math.min(today, 20));
      expect(body.match(/\(showing 20\)/g) ?? []).toHaveLength([overdue, today].filter((n) => n > 20).length);
      expect(body).not.toMatch(/Future|Finished/);
      expect(body).toContain(`${overdue + today + upcoming} open task(s) in total.`);
    } finally {
      vi.useRealTimers();
    }
  });
});
