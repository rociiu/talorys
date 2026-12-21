import type { ToolActivity } from "@talorys/shared";

export interface FallbackInput {
  /** Reconciled tool activities with current persisted approval and task-plan statuses. */
  tools: readonly ToolActivity[];
  /** Activity ids backed by an unresolved (uncertain) durable journal claim. */
  uncertainToolIds?: ReadonlySet<string>;
  /** Local tool names that only read data (never mutate state). */
  readOnlyTools?: ReadonlySet<string>;
}

/** True when an error message indicates the execution outcome is ambiguous or interrupted. */
export function isAmbiguousToolError(error: string | null | undefined): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower === "execution was interrupted."
    || lower.includes("interrupted")
    || lower.includes("uncertain")
    || lower.includes("may already have run")
    || lower.includes("may or may not have run")
    || lower.includes("outcome is unknown")
  );
}

interface OutcomeCounts {
  pendingApprovals: number;
  executingApprovals: number;
  approvedActions: number;
  cancelledActions: number;
  expiredApprovals: number;
  failedApprovals: number;
  pendingPlans: number;
  confirmedPlans: number;
  cancelledPlans: number;
  expiredPlans: number;
  completedMutations: number;
  readOnlySuccess: number;
  failedTools: number;
  uncertain: number;
}

function classifyOutcomes(input: FallbackInput): OutcomeCounts {
  const counts: OutcomeCounts = {
    pendingApprovals: 0,
    executingApprovals: 0,
    approvedActions: 0,
    cancelledActions: 0,
    expiredApprovals: 0,
    failedApprovals: 0,
    pendingPlans: 0,
    confirmedPlans: 0,
    cancelledPlans: 0,
    expiredPlans: 0,
    completedMutations: 0,
    readOnlySuccess: 0,
    failedTools: 0,
    uncertain: 0,
  };

  for (const tool of input.tools) {
    if (tool.plan) {
      switch (tool.plan.status) {
        case "pending":
          counts.pendingPlans++;
          break;
        case "confirmed":
          counts.confirmedPlans++;
          break;
        case "cancelled":
          counts.cancelledPlans++;
          break;
        case "expired":
          counts.expiredPlans++;
          break;
      }
      continue;
    }

    if (tool.approval) {
      switch (tool.approval.status) {
        case "pending":
          counts.pendingApprovals++;
          break;
        case "executing":
          counts.executingApprovals++;
          break;
        case "approved":
          counts.approvedActions++;
          break;
        case "cancelled":
          counts.cancelledActions++;
          break;
        case "expired":
          counts.expiredApprovals++;
          break;
        case "failed":
          if (isAmbiguousToolError(tool.approval.error)) counts.uncertain++;
          else counts.failedApprovals++;
          break;
      }
      continue;
    }

    if (input.uncertainToolIds?.has(tool.id) || tool.status === "running") {
      counts.uncertain++;
      continue;
    }

    if (tool.status === "error") {
      if (isAmbiguousToolError(tool.error)) counts.uncertain++;
      else counts.failedTools++;
      continue;
    }

    // status === "success" without approval or plan.
    if (input.readOnlyTools?.has(tool.name)) counts.readOnlySuccess++;
    else counts.completedMutations++;
  }

  return counts;
}

/**
 * Generates a concise, deterministic assistant reply when a completed turn produced no text.
 * Based strictly on reconciled persisted outcomes — never claims success when any operation
 * failed, remains uncertain, or is still waiting on the owner.
 */
export function buildFallbackResponse(input: FallbackInput): string {
  if (input.tools.length === 0) {
    return "I wasn't able to produce a response. Please try rephrasing.";
  }

  const c = classifyOutcomes(input);
  const failedTotal = c.failedApprovals + c.failedTools;
  const nonReadBuckets = [
    c.pendingApprovals,
    c.executingApprovals,
    c.approvedActions,
    c.cancelledActions,
    c.expiredApprovals,
    c.pendingPlans,
    c.confirmedPlans,
    c.cancelledPlans,
    c.expiredPlans,
    c.completedMutations,
    failedTotal,
    c.uncertain,
  ].filter((n) => n > 0).length;

  // Read-only tool calls without a model answer never imply a mutation succeeded.
  if (nonReadBuckets === 0) {
    return "I checked the requested information, but I wasn't able to produce a response. Please try rephrasing.";
  }

  // Clean single-category responses.
  if (nonReadBuckets === 1) {
    if (c.pendingPlans > 0) {
      return c.pendingPlans === 1
        ? "I've proposed a plan for you to review. Nothing is created until you confirm it."
        : `I've proposed ${c.pendingPlans} plans for you to review. Nothing is created until you confirm them.`;
    }
    if (c.confirmedPlans > 0) {
      return c.confirmedPlans === 1
        ? "The task plan was confirmed and its tasks were created."
        : `${c.confirmedPlans} task plans were confirmed and their tasks were created.`;
    }
    if (c.cancelledPlans > 0) {
      return c.cancelledPlans === 1
        ? "The proposed task plan was cancelled. No tasks were created."
        : `${c.cancelledPlans} proposed task plans were cancelled. No tasks were created.`;
    }
    if (c.expiredPlans > 0) {
      return c.expiredPlans === 1
        ? "The proposed task plan expired without confirmation. No tasks were created."
        : `${c.expiredPlans} proposed task plans expired without confirmation. No tasks were created.`;
    }
    if (c.pendingApprovals > 0) {
      return c.pendingApprovals === 1
        ? "I've proposed an action for your approval."
        : `I've proposed ${c.pendingApprovals} actions for your approval.`;
    }
    if (c.executingApprovals > 0) {
      return c.executingApprovals === 1
        ? "The approved action is currently executing."
        : `${c.executingApprovals} approved actions are currently executing.`;
    }
    if (c.approvedActions > 0) {
      return c.approvedActions === 1
        ? "The approved action has completed."
        : `All ${c.approvedActions} approved actions have completed.`;
    }
    if (c.cancelledActions > 0) {
      return c.cancelledActions === 1
        ? "The proposed action was cancelled. Nothing was changed."
        : `${c.cancelledActions} proposed actions were cancelled. Nothing was changed.`;
    }
    if (c.expiredApprovals > 0) {
      return c.expiredApprovals === 1
        ? "The approval request expired without taking effect."
        : `${c.expiredApprovals} approval requests expired without taking effect.`;
    }
    if (c.completedMutations > 0) {
      return c.completedMutations === 1
        ? "Done."
        : `Completed ${c.completedMutations} actions.`;
    }
    if (failedTotal > 0) {
      if (c.failedApprovals > 0 && c.failedTools === 0) {
        return c.failedApprovals === 1
          ? "The approved action failed. Check the details above before trying again."
          : `${c.failedApprovals} approved actions failed. Check the details above before trying again.`;
      }
      return failedTotal === 1
        ? "The action failed. Check the details above before trying again."
        : `${failedTotal} actions failed. Check the details above before trying again.`;
    }
    if (c.uncertain > 0) {
      return c.uncertain === 1
        ? "An action's outcome is uncertain. Check your data before trying again."
        : `${c.uncertain} actions have uncertain outcomes. Check your data before trying again.`;
    }
  }

  // Mixed outcomes: surface every recorded state concisely without hiding failures or uncertainty.
  const clauses: string[] = [];
  if (c.completedMutations > 0) {
    clauses.push(c.completedMutations === 1 ? "1 action completed" : `${c.completedMutations} actions completed`);
  }
  if (c.approvedActions > 0) {
    clauses.push(c.approvedActions === 1 ? "1 approved action completed" : `${c.approvedActions} approved actions completed`);
  }
  if (c.confirmedPlans > 0) {
    clauses.push(c.confirmedPlans === 1 ? "1 task plan was confirmed" : `${c.confirmedPlans} task plans were confirmed`);
  }
  if (c.executingApprovals > 0) {
    clauses.push(c.executingApprovals === 1 ? "1 approved action is currently executing" : `${c.executingApprovals} approved actions are currently executing`);
  }
  if (c.pendingApprovals > 0) {
    clauses.push(c.pendingApprovals === 1 ? "1 action is awaiting your approval" : `${c.pendingApprovals} actions are awaiting your approval`);
  }
  if (c.pendingPlans > 0) {
    clauses.push(c.pendingPlans === 1 ? "1 task plan is awaiting your review" : `${c.pendingPlans} task plans are awaiting your review`);
  }
  if (c.cancelledActions > 0) {
    clauses.push(c.cancelledActions === 1 ? "1 proposed action was cancelled" : `${c.cancelledActions} proposed actions were cancelled`);
  }
  if (c.expiredApprovals > 0) {
    clauses.push(c.expiredApprovals === 1 ? "1 approval expired" : `${c.expiredApprovals} approvals expired`);
  }
  if (c.cancelledPlans > 0) {
    clauses.push(c.cancelledPlans === 1 ? "1 task plan was cancelled" : `${c.cancelledPlans} task plans were cancelled`);
  }
  if (c.expiredPlans > 0) {
    clauses.push(c.expiredPlans === 1 ? "1 task plan expired" : `${c.expiredPlans} task plans expired`);
  }
  if (failedTotal > 0) {
    clauses.push(failedTotal === 1 ? "1 action failed" : `${failedTotal} actions failed`);
  }
  if (c.uncertain > 0) {
    clauses.push(
      c.uncertain === 1
        ? "1 action has an uncertain outcome (check your data before trying again)"
        : `${c.uncertain} actions have uncertain outcomes (check your data before trying again)`,
    );
  }

  const joined = clauses.join("; ");
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}
