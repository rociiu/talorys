import type { EventActionRun, EventStatus } from "@talorys/shared";

const TERMINAL_STATUSES = new Set<EventStatus>([
  "completed",
  "partially_failed",
  "ignored",
  "failed",
  "cancelled",
]);

/** True when an event is no longer actively awaiting dispatcher execution. */
export function isTerminalEventStatus(status: EventStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * True when an owner may attempt a manual retry on an event.
 * Authorization cancellation is terminal: cancelled events cannot be manually retried to bypass revocation.
 * Only failed or partially_failed live events with eligible authorized unfinished actions may retry.
 */
export function canManuallyRetryEvent(status: EventStatus, isImported: boolean): boolean {
  if (isImported) return false;
  return status === "failed" || status === "partially_failed";
}

/**
 * Computes the authoritative aggregate event status from its persisted action runs.
 * Preserves retry/failure/approval/partial-failure visibility deterministically:
 * - Any `running` action -> `processing`
 * - Any `pending` action (not yet run) -> `pending` (or `retry_scheduled` when `hasRetryScheduled`)
 * - Any `awaiting_approval` -> `awaiting_approval`
 * - Explicit `ignore_event` succeeded (with no other succeeded/failed actions) -> `ignored`
 * - Both `succeeded` and `failed` -> `partially_failed`
 * - Only `failed` (zero `succeeded`) -> `failed`
 * - Only `succeeded` (with zero `failed`, even if obsolete actions were `cancelled`) -> `completed`
 * - Only `cancelled` -> `cancelled`
 * - No action runs -> `ignored`
 */
export function computeAggregateEventStatus(
  runs: readonly Pick<EventActionRun, "status" | "action_type" | "error">[],
  opts: { retryScheduled?: boolean } = {},
): { status: EventStatus; lastError: string | null } {
  if (runs.length === 0) return { status: "ignored", lastError: null };

  const anyRunning = runs.some((r) => r.status === "running");
  if (anyRunning) return { status: "processing", lastError: null };

  const failedErrors = runs.filter((r) => r.status === "failed" && r.error).map((r) => r.error!);
  const cancelledErrors = runs.filter((r) => r.status === "cancelled" && r.error).map((r) => r.error!);
  const lastError = failedErrors[failedErrors.length - 1] ?? cancelledErrors[cancelledErrors.length - 1] ?? null;

  if (opts.retryScheduled) {
    return { status: "retry_scheduled", lastError };
  }

  const anyPending = runs.some((r) => r.status === "pending");
  if (anyPending) {
    return { status: "pending", lastError };
  }

  const anyAwaiting = runs.some((r) => r.status === "awaiting_approval");
  if (anyAwaiting) {
    return { status: "awaiting_approval", lastError: failedErrors[failedErrors.length - 1] ?? null };
  }

  const ignoreSucceeded = runs.some((r) => r.action_type === "ignore_event" && r.status === "succeeded");
  const realSucceeded = runs.some((r) => r.action_type !== "ignore_event" && r.status === "succeeded");
  const anyFailed = runs.some((r) => r.status === "failed");
  const anyCancelled = runs.some((r) => r.status === "cancelled");

  if (realSucceeded && anyFailed) {
    return { status: "partially_failed", lastError };
  }
  if (anyFailed) {
    return { status: "failed", lastError };
  }
  if (ignoreSucceeded && !realSucceeded) {
    return { status: "ignored", lastError: null };
  }
  if (realSucceeded) {
    return { status: "completed", lastError: null };
  }
  if (anyCancelled) {
    return { status: "cancelled", lastError };
  }
  return { status: "ignored", lastError: null };
}
