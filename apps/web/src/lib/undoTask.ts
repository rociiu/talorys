import type { QueryClient } from "@tanstack/react-query";
import type { Task, TaskReopenStatus } from "@talorys/shared";
import { taskDataKeys } from "../hooks/queries";
import { errorMessage, type PushToast } from "../hooks/toast";
import { ApiError, api } from "./api";
import { i18nNow } from "./i18n";

export interface TaskCompletionUndoTarget {
  id: string;
  previousStatus: TaskReopenStatus;
  completionVersion: number;
}

/**
 * Creates a one-shot, navigation-safe Undo handler for a specific task completion operation.
 *
 * Uses the atomic conditional backend endpoint `POST /tasks/:id/undo-complete` bound to
 * the exact `completion_version` returned when the task was completed, preventing stale
 * Undo actions or TOCTOU races from overwriting newer task state.
 */
export function createTaskCompletionUndo(qc: QueryClient, pushToast: PushToast, target: TaskCompletionUndoTarget): () => void {
  let triggered = false;

  return () => {
    if (triggered) return;
    triggered = true;
    void (async () => {
      try {
        await api<{ task: Task }>(`/tasks/${encodeURIComponent(target.id)}/undo-complete`, {
          method: "POST",
          body: {
            previous_status: target.previousStatus,
            completion_version: target.completionVersion,
          },
        });
        await Promise.all(taskDataKeys.map((key) => qc.invalidateQueries({ queryKey: [...key] })));
      } catch (error) {
        if (error instanceof ApiError && (error.code === "CONFLICT" || error.code === "NOT_FOUND")) {
          await Promise.all(taskDataKeys.map((key) => qc.invalidateQueries({ queryKey: [...key] })));
          pushToast(i18nNow().t(error.code === "NOT_FOUND" ? "tasks.undoDeleted" : "tasks.undoStale"));
          return;
        }
        pushToast(errorMessage(error, i18nNow().t("common.somethingWentWrong")), "error");
      }
    })();
  };
}
