import { expect, it } from "vitest";
import { inAgent } from "./helpers";

it("pages runs with identical timestamps without gaps or repeats", async () => {
  await inAgent(({ services: { automationsRepo: repo, db } }) => {
    const automation = repo.create({
      name: "History", kind: "reminder", message: "Test", schedule: { type: "daily", time: "09:00" }, enabled: false,
    });
    const ids = Array.from({ length: 26 }, () => repo.startRun(automation).id);
    const before = "2026-01-01T00:00:00.000Z";
    db.run("UPDATE tal_automation_runs SET started_at = ? WHERE automation_id = ?", before, automation.id);
    const opts = { automationId: automation.id, limit: 25 };
    const first = repo.runs(opts);
    const second = repo.runs({ ...opts, before, beforeId: first.at(-1)!.id });
    expect([...first, ...second].map(run => run.id)).toEqual(ids.sort().reverse());
    expect(repo.runs({ ...opts, before })).toEqual([]);
  });
});
