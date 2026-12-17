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

  it("restores exact previous status ('todo' and 'in_progress') and invalidates taskDataKeys", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return mockJsonResponse({ task: { id: url.split("/").pop(), status: "done" } });
      }
      return mockJsonResponse({ task: { id: url.split("/").pop(), status: JSON.parse(String(init.body)).status } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    const undoTodo = createTaskCompletionUndo(qc, toast, { id: "t-1", status: "todo" });
    const undoProgress = createTaskCompletionUndo(qc, toast, { id: "t-2", status: "in_progress" });

    undoTodo();
    // Duplicate click on the same undo is a no-op
    undoTodo();
    undoProgress();

    await vi.waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledTimes(taskDataKeys.length * 2);
    });

    const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches).toHaveLength(2);
    expect(patches[0]?.[0]).toBe("/api/tasks/t-1");
    expect(JSON.parse(String(patches[0]?.[1]?.body))).toEqual({ status: "todo" });
    expect(patches[1]?.[0]).toBe("/api/tasks/t-2");
    expect(JSON.parse(String(patches[1]?.[1]?.body))).toEqual({ status: "in_progress" });
    expect(toast).not.toHaveBeenCalled();
  });

  it("does not overwrite a newer manual status change if the task is no longer done", async () => {
    const fetchMock = vi.fn(async () => mockJsonResponse({ task: { id: "t-3", status: "in_progress" } }));
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    createTaskCompletionUndo(qc, toast, { id: "t-3", status: "todo" })();

    await vi.waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledTimes(taskDataKeys.length);
    });

    const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches).toHaveLength(0);
    expect(toast).not.toHaveBeenCalled();
  });

  it("surfaces a localized error toast when the undo request fails", async () => {
    const fetchMock = vi.fn(async () => mockJsonResponse({ error: "Server exploded" }, 500));
    vi.stubGlobal("fetch", fetchMock);

    const invalidateQueries = vi.fn(async () => undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const toast = vi.fn();

    createTaskCompletionUndo(qc, toast, { id: "t-4", status: "todo" })();

    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Talorys is temporarily unavailable.", "error");
    });
  });
});
