import type { QueryClient } from "@tanstack/react-query";
import type { Task } from "@talorys/shared";
import { taskDataKeys } from "../hooks/queries";
import type { PushToast } from "../hooks/toast";
import { errorMessage } from "../hooks/toast";
import { api } from "./api";
import { i18nNow } from "./i18n";

/**
 * Creates a one-shot, navigation-safe Undo handler for a task completion toast.
 *
 * Runs directly against the API and global QueryClient so clicking Undo still
 * works if the user navigated away from Today/Tasks before clicking it.
 * Before reverting, checks the server's current task status so a newer manual
 * edit is never overwritten.
 */
export function createTaskCompletionUndo(
  qc: QueryClient,
  pushToast: PushToast,
  task: Pick<Task, "id" | "status">,
): () => void {
  const previousStatus: Task["status"] = task.status === "in_progress" ? "in_progress" : "todo";
  let triggered = false;

  return () => {
    if (triggered) return;
    triggered = true;
    void (async () => {
      try {
        const { task: latest } = await api<{ task: Task }>(`/tasks/${encodeURIComponent(task.id)}`);
        if (latest.status !== "done") {
          await Promise.all(taskDataKeys.map((key) => qc.invalidateQueries({ queryKey: [...key] })));
          return;
        }
        await api<{ task: Task }>(`/tasks/${encodeURIComponent(task.id)}`, {
          method: "PATCH",
          body: { status: previousStatus },
        });
        await Promise.all(taskDataKeys.map((key) => qc.invalidateQueries({ queryKey: [...key] })));
      } catch (error) {
        pushToast(errorMessage(error, i18nNow().t("common.somethingWentWrong")), "error");
      }
    })();
  };
}
