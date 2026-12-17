import type { Task } from "@talorys/shared";
import { describe, expect, it, vi } from "vitest";
import { client, inAgent, loggedIn } from "./helpers";

describe("atomic version-aware task completion undo", () => {
  it("supports undoing todo and in_progress completions, rejects stale undo after reopen/recomplete, and preserves unrelated fields", async () => {
    const tag = `undo-${crypto.randomUUID().slice(0, 8)}`;
    const createdTaskIds: string[] = [];
    let projectId = "";

    await inAgent((agent) => {
      projectId = agent.services.projects.create({ name: `Proj ${tag}` }).id;
    });

    try {
      const c = await loggedIn();

      // Unauthenticated undo is rejected
      expect(
        (
          await client().call("/api/tasks/nonexistent/undo-complete", {
            method: "POST",
            body: { previous_status: "todo", completion_version: 1 },
          })
        ).status,
      ).toBe(401);

      // 1. Completing and undoing a `todo` task
      const { task: todoTask } = await c.json<{ task: Task }>("/api/tasks", {
        method: "POST",
        body: { title: `${tag} todo task`, description: "Original body", priority: "high", project_id: projectId },
      });
      createdTaskIds.push(todoTask.id);
      expect(todoTask.completion_version).toBe(0);

      const { task: completed1 } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "done" },
      });
      expect(completed1.status).toBe("done");
      expect(completed1.completed_at).toBeTruthy();
      expect(completed1.completion_version).toBe(1);

      // Modify unrelated fields while done; Undo must preserve them
      await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { title: `${tag} edited title`, description: "Updated body", priority: "urgent" },
      });

      const { task: undoneTodo } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}/undo-complete`, {
        method: "POST",
        body: { previous_status: "todo", completion_version: completed1.completion_version },
      });
      expect(undoneTodo.status).toBe("todo");
      expect(undoneTodo.completed_at).toBeNull();
      expect(undoneTodo.title).toBe(`${tag} edited title`);
      expect(undoneTodo.description).toBe("Updated body");
      expect(undoneTodo.priority).toBe("urgent");
      expect(undoneTodo.project_id).toBe(projectId);

      // 2. Completing, reopening to `in_progress`, and recompleting -> stale older undo must be rejected with 409
      const { task: inProgressTask } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "in_progress" },
      });
      expect(inProgressTask.status).toBe("in_progress");

      const { task: completed2 } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "done" },
      });
      expect(completed2.status).toBe("done");
      expect(completed2.completion_version).toBe(2);

      // Older Undo (completion_version = 1) MUST fail with 409 even though task is currently `done`
      const staleRes = await c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
        method: "POST",
        body: { previous_status: "todo", completion_version: completed1.completion_version },
      });
      expect(staleRes.status).toBe(409);
      const staleBody = (await staleRes.json()) as { error: { code: string } };
      expect(staleBody.error.code).toBe("CONFLICT");

      // Task remains `done` at completion_version 2
      const { task: stillDone } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`);
      expect(stillDone.status).toBe("done");
      expect(stillDone.completion_version).toBe(2);

      // Latest valid Undo (completion_version = 2) succeeds and restores `in_progress`
      const { task: undoneProgress } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}/undo-complete`, {
        method: "POST",
        body: { previous_status: "in_progress", completion_version: completed2.completion_version },
      });
      expect(undoneProgress.status).toBe("in_progress");
      expect(undoneProgress.completed_at).toBeNull();

      // 3. Concurrent modification before conditional undo (reopened externally) returns 409
      const { task: completed3 } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "done" },
      });
      expect(completed3.completion_version).toBe(3);

      await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "in_progress" },
      });
      const modifiedRes = await c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
        method: "POST",
        body: { previous_status: "todo", completion_version: completed3.completion_version },
      });
      expect(modifiedRes.status).toBe(409);

      // 4. Multiple competing Undo operations for the same completion_version: only one succeeds
      const { task: completed4 } = await c.json<{ task: Task }>(`/api/tasks/${todoTask.id}`, {
        method: "PATCH",
        body: { status: "done" },
      });
      const [competingA, competingB] = await Promise.all([
        c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
          method: "POST",
          body: { previous_status: "in_progress", completion_version: completed4.completion_version },
        }),
        c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
          method: "POST",
          body: { previous_status: "in_progress", completion_version: completed4.completion_version },
        }),
      ]);
      const statuses = [competingA.status, competingB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      // 5. Validation rejects unsupported previous_status ("done") and non-positive completion_version
      expect(
        (
          await c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
            method: "POST",
            body: { previous_status: "done", completion_version: completed4.completion_version },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
            method: "POST",
            body: { previous_status: "todo", completion_version: 0 },
          })
        ).status,
      ).toBe(400);

      // 6. Undo after task deletion returns 404
      await c.call(`/api/tasks/${todoTask.id}`, { method: "DELETE" });
      createdTaskIds.pop();
      const deletedRes = await c.call(`/api/tasks/${todoTask.id}/undo-complete`, {
        method: "POST",
        body: { previous_status: "todo", completion_version: completed4.completion_version },
      });
      expect(deletedRes.status).toBe(404);
    } finally {
      await inAgent((agent) => {
        for (const id of createdTaskIds) {
          try {
            agent.services.tasks.delete(id);
          } catch {
            /* already deleted */
          }
        }
        if (projectId) agent.services.projects.delete(projectId);
      });
    }
  });

  it("distinguishes consecutive completions within the exact same millisecond timestamp", async () => {
    vi.useFakeTimers();
    const fixedTime = new Date("2026-12-17T10:00:00.000Z");
    vi.setSystemTime(fixedTime);

    let taskId = "";
    try {
      await inAgent((agent) => {
        const tasks = agent.services.tasks;
        const created = tasks.create({ title: "Same-ms completion test" });
        taskId = created.id;

        const firstDone = tasks.update(taskId, { status: "done" });
        tasks.update(taskId, { status: "in_progress" });
        const secondDone = tasks.update(taskId, { status: "done" });

        // Both completions occurred within the exact same millisecond
        expect(firstDone.completed_at).toBe(secondDone.completed_at);
        expect(firstDone.completion_version).toBe(1);
        expect(secondDone.completion_version).toBe(2);

        // Stale undo from first completion is rejected despite identical completed_at
        expect(() => tasks.undoComplete(taskId, "todo", firstDone.completion_version)).toThrow(/changed since it was completed/i);
        expect(tasks.require(taskId).status).toBe("done");

        // Latest undo from second completion succeeds
        const reopened = tasks.undoComplete(taskId, "in_progress", secondDone.completion_version);
        expect(reopened.status).toBe("in_progress");
        expect(reopened.completed_at).toBeNull();
      });
    } finally {
      vi.useRealTimers();
      if (taskId) {
        await inAgent((agent) => {
          try {
            agent.services.tasks.delete(taskId);
          } catch {
            /* ignore */
          }
        });
      }
    }
  });
});
