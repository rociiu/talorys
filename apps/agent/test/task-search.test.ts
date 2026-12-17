import type { TaskCategoryPage } from "@talorys/shared";
import { describe, expect, it } from "vitest";
import { inAgent, loggedIn } from "./helpers";

describe("paginated server-side task search", () => {
  it("filters title and description before pagination, preserves category/project counts, and escapes SQL wildcards", async () => {
    const tag = `srch-${crypto.randomUUID().slice(0, 8)}`;
    const future = "2099-06-15T12:00:00.000Z";
    const past = "2020-01-15T12:00:00.000Z";
    const createdTaskIds: string[] = [];
    let projectAId = "";
    let projectBId = "";

    await inAgent((agent) => {
      const s = agent.services;
      projectAId = s.projects.create({ name: `Alpha ${tag}` }).id;
      projectBId = s.projects.create({ name: `Beta ${tag}` }).id;

      // 4 unscheduled tasks matching `${tag} needle` (3 by title, 1 by description) across two projects
      createdTaskIds.push(
        s.tasks.create({ title: `${tag} needle alpha 1`, project_id: projectAId, priority: "urgent" }).id,
        s.tasks.create({ title: `${tag} needle alpha 2`, project_id: projectAId, priority: "high" }).id,
        s.tasks.create({ title: `${tag} other title`, description: `Has ${tag} needle in body`, project_id: projectAId, priority: "medium" }).id,
        s.tasks.create({ title: `${tag} needle beta`, project_id: projectBId, priority: "low" }).id,
        // Upcoming matching task
        s.tasks.create({ title: `${tag} needle upcoming`, due_at: future, project_id: projectAId }).id,
        // Overdue matching task
        s.tasks.create({ title: `${tag} needle overdue`, due_at: past, project_id: projectAId }).id,
        // Completed matching task
        s.tasks.create({ title: `${tag} needle done`, status: "done", project_id: projectAId }).id,
        // Non-matching noise task in projectA
        s.tasks.create({ title: `${tag} unrelated noise`, project_id: projectAId }).id,
        // Wildcard edge-case tasks
        s.tasks.create({ title: `${tag} 100%_literal\\path` }).id,
        s.tasks.create({ title: `${tag} 100XliteralZpath` }).id,
      );
    });

    try {
      const c = await loggedIn();

      // 1. Multi-page search across unscheduled matches (4 total, limit=2)
      const q = encodeURIComponent(`${tag} needle`);
      const page1 = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=unscheduled&q=${q}&limit=2&offset=0`);
      const page2 = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=unscheduled&q=${q}&limit=2&offset=2`);

      expect(page1.counts.unscheduled).toBe(4);
      expect(page1.tasks).toHaveLength(2);
      expect(page2.counts.unscheduled).toBe(4);
      expect(page2.tasks).toHaveLength(2);

      const allFoundTitles = [...page1.tasks, ...page2.tasks].map((t) => t.title);
      expect(new Set(allFoundTitles).size).toBe(4);
      // Includes the description-only match beyond page 1
      expect(allFoundTitles).toContain(`${tag} other title`);
      expect(allFoundTitles).toContain(`${tag} needle beta`);

      // Filtered counts across every category reflect only matching tasks
      expect(page1.counts).toMatchObject({
        overdue: 1,
        upcoming: 1,
        unscheduled: 4,
        open: 6,
        completed: 1,
      });

      // 2. Search combined with project_id filter
      const projectFiltered = await c.json<TaskCategoryPage>(
        `/api/tasks/categories?category=open&project_id=${encodeURIComponent(projectAId)}&q=${q}&limit=10&offset=0`,
      );
      expect(projectFiltered.counts.open).toBe(5); // 3 unscheduled + 1 upcoming + 1 overdue in projectA
      expect(projectFiltered.tasks).toHaveLength(5);
      expect(projectFiltered.counts).toMatchObject({
        overdue: 1,
        upcoming: 1,
        unscheduled: 3,
        open: 5,
        completed: 1,
      });
      expect(projectFiltered.tasks.every((t) => t.project_id === projectAId)).toBe(true);

      // 3. SQL wildcard characters (%, _, \) match literally, not as wildcards
      const literalQuery = encodeURIComponent(`${tag} 100%_literal\\path`);
      const literalPage = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=open&q=${literalQuery}`);
      expect(literalPage.counts.open).toBe(1);
      expect(literalPage.tasks).toHaveLength(1);
      expect(literalPage.tasks[0]?.title).toBe(`${tag} 100%_literal\\path`);

      // 4. Empty / whitespace q matches baseline omitted q (backward compatibility)
      const omitted = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=open&project_id=${encodeURIComponent(projectAId)}`);
      const blank = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=open&project_id=${encodeURIComponent(projectAId)}&q=%20%20`);
      expect(blank.counts).toEqual(omitted.counts);
      // Includes the non-matching noise task (5 matching open + 1 unrelated open = 6)
      expect(omitted.counts.open).toBe(6);

      // 5. Non-existent search returns zero counts and empty list
      const empty = await c.json<TaskCategoryPage>(`/api/tasks/categories?category=open&q=${encodeURIComponent(`${tag}-no-such-task`)}`);
      expect(empty.tasks).toEqual([]);
      expect(empty.counts.open).toBe(0);
    } finally {
      await inAgent((agent) => {
        for (const id of createdTaskIds) agent.services.tasks.delete(id);
        if (projectAId) agent.services.projects.delete(projectAId);
        if (projectBId) agent.services.projects.delete(projectBId);
      });
    }
  });
});
