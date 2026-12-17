import type { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { taskDataKeys } from "../src/hooks/queries";
import { createTaskCompletionUndo } from "../src/lib/undoTask";

function mockJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createTaskCompletionUndo", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends atomic undo-complete for todo and in_progress, deduplicates clicks, and invalidates taskDataKeys", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body)) as { previous_status: string; completion_version: number };
      return mockJsonResponse({
        task: {
          id: url.split("/")[3],
          status: payload.previous_status,
          completion_version: payload.completion_version,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    const undoTodo = createTaskCompletionUndo(qc, toast, { id: "t-1", previousStatus: "todo", completionVersion: 1 });
    const undoProgress = createTaskCompletionUndo(qc, toast, { id: "t-2", previousStatus: "in_progress", completionVersion: 3 });

    undoTodo();
    // Duplicate click on the same Undo action is ignored
    undoTodo();
    undoProgress();

    await vi.waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledTimes(taskDataKeys.length * 2);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/tasks/t-1/undo-complete");
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      previous_status: "todo",
      completion_version: 1,
    });

    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/tasks/t-2/undo-complete");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      previous_status: "in_progress",
      completion_version: 3,
    });
    expect(toast).not.toHaveBeenCalled();
  });

  it("handles stale 409 CONFLICT by invalidating caches and showing localized stale feedback", async () => {
    const fetchMock = vi.fn(async () =>
      mockJsonResponse({ error: { code: "CONFLICT", message: "This task has changed since it was completed." } }, 409),
    );
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    createTaskCompletionUndo(qc, toast, { id: "t-3", previousStatus: "todo", completionVersion: 1 })();

    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Task was already updated, so undo was skipped.");
    });
    expect(invalidateQueries).toHaveBeenCalledTimes(taskDataKeys.length);
  });

  it("handles deleted 404 NOT_FOUND by invalidating caches and showing localized deleted feedback", async () => {
    const fetchMock = vi.fn(async () =>
      mockJsonResponse({ error: { code: "NOT_FOUND", message: "Task not found" } }, 404),
    );
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    createTaskCompletionUndo(qc, toast, { id: "t-deleted", previousStatus: "in_progress", completionVersion: 2 })();

    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Task was already deleted.");
    });
    expect(invalidateQueries).toHaveBeenCalledTimes(taskDataKeys.length);
  });

  it("surfaces a localized error toast when the undo request fails with 500", async () => {
    const fetchMock = vi.fn(async () => mockJsonResponse({ error: "Server exploded" }, 500));
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    createTaskCompletionUndo(qc, toast, { id: "t-4", previousStatus: "todo", completionVersion: 1 })();

    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Talorys is temporarily unavailable.", "error");
    });
    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});
