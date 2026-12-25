import { createHash } from "node:crypto";
import type { ToolJournal } from "../agent/tool-journal";
import type { PendingAction } from "@talorys/shared";
import { AppError, NotFoundError } from "../api/errors";
import type { z } from "zod";
import type { Services } from "../services/container";
import type { ScopedDocumentTarget, TurnSourceRegistry } from "../files/retrieval";

const PROTECTED_MEMORY_WRITE_TOOLS = new Set(["remember", "update_memory"]);

export type ToolPermission = "read" | "write" | "destructive";

export interface LateToolSettlement {
  signature: string;
  callId?: string;
  name: string;
  label: string;
  status: "success" | "error";
  error?: string;
  approvalId?: string;
  planId?: string;
}

export interface ToolContext {
  services: Services;
  timezone: string;
  /** "chat" for interactive turns; "scheduled" for automation runs (read-only + notify). */
  mode: "chat" | "scheduled";
  /** The chat conversation, which owns any destructive actions proposed during the turn. */
  conversationId?: string;
  /** Aborts when the owner stops the turn; tools that wait on the network should honour it. */
  signal?: AbortSignal;
  journal?: ToolJournal;
  /** Tools that already produced side effects in a previous attempt of this turn. */
  retryWrites?: ReadonlySet<string>;
  retryUncertain?: boolean;
  /** Called if an already-dispatched async tool finishes after the executor has been sealed. */
  onLateSettlement?: (settlement: LateToolSettlement) => void;
  /** Explicitly approved document scope for this chat turn (attached files or explicit project scope). */
  documentScope?: {
    targets: readonly ScopedDocumentTarget[];
    versionIds: ReadonlySet<string>;
    projectId?: string | null;
    sourceRegistry?: TurnSourceRegistry;
  };
  /** True once this conversation has consumed protected document content or private file metadata. */
  conversationProtected?: boolean;
  /** Called immediately when a file tool accesses private file metadata or content in chat. */
  onDocumentAccess?: (reason: string) => void;
}

/** The exact target of a destructive call, resolved before anything changes. */
export interface PreparedAction {
  targetId: string;
  /** Shown to the owner on the approval card, e.g. `Delete task “Buy milk”`. */
  summary: string;
  /** Extra validated input `commit` needs (e.g. a note's replacement text), stored with the proposal. */
  payload?: unknown;
  /** Text the action will write, shown in full on the approval card so the owner sees what they approve. */
  preview?: string;
}

interface BaseTool<S extends z.ZodType> {
  name: string;
  description: string;
  input: S;
  /** Max invocations of this tool in a single turn (in addition to the global budget). */
  maxCallsPerTurn?: number;
  /** Purely synchronous SQLite mutation, safe to commit with its execution receipt. */
  atomic?: true;
  /** Short human-readable label for the UI, e.g. "Adding task “Buy milk”". */
  label: (input: z.infer<S>) => string;
  /**
   * Set on tools that send their arguments outside Talorys: remote MCP tools (`source` is the server
   * id) and the built-in web search (`web-search`). They are offered in chat only, never in scheduled runs.
   */
  external?: { source: string };
}

export interface ImmediateTool<S extends z.ZodType = z.ZodType, R = unknown> extends BaseTool<S> {
  permission: "read" | "write";
  /** Optional synchronous precondition check that runs before any durable write claim is recorded. */
  validate?: (input: z.infer<S>, ctx: ToolContext) => void;
  execute: (input: z.infer<S>, ctx: ToolContext) => R | Promise<R>;
}

/**
 * A destructive tool never runs during the agent's turn. `prepare` resolves the target
 * without changing anything; `commit` runs only after the owner approves that exact action.
 * `snapshot` returns the fields the approval card describes (null if the target is gone);
 * approval is refused if they changed after the proposal.
 */
export interface DestructiveTool<S extends z.ZodType = z.ZodType> extends BaseTool<S> {
  permission: "destructive";
  prepare: (input: z.infer<S>, ctx: ToolContext) => PreparedAction;
  snapshot: (targetId: string, ctx: ToolContext) => unknown;
  commit: (targetId: string, ctx: ToolContext, payload: unknown) => unknown;
}

export type ToolDefinition<S extends z.ZodType = z.ZodType, R = unknown> = ImmediateTool<S, R> | DestructiveTool<S>;

export function defineTool<S extends z.ZodType, R>(def: ToolDefinition<S, R>): ToolDefinition<S, R> {
  return def;
}

/** Quotes a title for an approval summary, shortened so the card stays readable. */
export function quoteTitle(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return `“${clean.length > max ? `${clean.slice(0, max - 1)}…` : clean}”`;
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ExecutorLimits {
  maxToolCalls: number;
}

/**
 * Executes tools for one agent turn with validation, permission checks,
 * a global call budget, per-tool caps and duplicate-call (loop) detection.
 */
export class ToolExecutor {
  private calls = 0;
  private readonly perTool = new Map<string, number>();
  private readonly signatures = new Map<string, number>();
  /** Approval requests created this turn, by provider tool-call id. */
  private readonly approvals = new Map<string, PendingAction>();
  /** Task plan drafts proposed this turn, by provider tool-call id. */
  private readonly plans = new Map<string, string>();
  private readonly receipts = new Map<string, string>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private sealed = false;

  constructor(
    private readonly tools: ToolDefinition[],
    private readonly ctx: ToolContext,
    private readonly limits: ExecutorLimits,
  ) {}

  get callCount(): number {
    return this.calls;
  }

  budgetExhausted(): boolean {
    return this.calls >= this.limits.maxToolCalls;
  }

  /**
   * Tools permitted in this context.
   * - Scheduled runs never get write, destructive, or external tools.
   * - Document-protected conversations never get external tools or automatic memory-writing tools.
   */
  available(): ToolDefinition[] {
    if (this.limits.maxToolCalls <= 0) return [];
    const protectedConv =
      Boolean(this.ctx.conversationProtected)
      || (this.ctx.conversationId ? this.ctx.services.conversations.isDocumentProtected(this.ctx.conversationId) : false);
    return this.tools.filter((t) => {
      if (this.ctx.mode !== "chat") {
        return !t.external && (t.permission === "read" || t.name === "notify_owner");
      }
      if (protectedConv && (t.external || PROTECTED_MEMORY_WRITE_TOOLS.has(t.name))) {
        return false;
      }
      return true;
    });
  }

  find(name: string): ToolDefinition | undefined {
    return this.available().find((t) => t.name === name);
  }

  approvalFor(callId: string): PendingAction | undefined {
    return this.approvals.get(callId);
  }

  /** The draft id of a task plan proposed by this call, if any. */
  planFor(callId: string): string | undefined {
    return this.plans.get(callId);
  }

  receiptFor(callId: string): string | undefined {
    return this.receipts.get(callId);
  }

  /** Prevents any new tool calls from starting once turn finalization begins. */
  seal(): void {
    this.sealed = true;
  }

  get isSealed(): boolean {
    return this.sealed;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /**
   * Waits up to `timeoutMs` for in-flight tool executions to settle.
   * Returns true if all in-flight calls settled within the bound, false if any remain outstanding.
   */
  async settle(timeoutMs = 2000): Promise<boolean> {
    if (this.inFlight.size === 0) return true;
    if (timeoutMs <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      while (this.inFlight.size > 0) {
        const batch = Promise.allSettled([...this.inFlight]).then(() => "settled" as const);
        const winner = await Promise.race([batch, deadline]);
        if (winner === "timeout") return false;
      }
      return true;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async execute(name: string, rawInput: unknown, callId?: string): Promise<unknown> {
    const run = this.executeInternal(name, rawInput, callId);
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
    }
  }

  private async executeInternal(name: string, rawInput: unknown, callId?: string): Promise<unknown> {
    if (this.sealed) {
      throw new ToolError("This response has already finished. No additional tools can run.");
    }
    this.ctx.signal?.throwIfAborted();
    const isProtected =
      Boolean(this.ctx.conversationProtected)
      || (this.ctx.conversationId ? this.ctx.services.conversations.isDocumentProtected(this.ctx.conversationId) : false);
    const rawTool = this.tools.find((t) => t.name === name);
    if (isProtected && rawTool?.external) {
      throw new ToolError("External tools are disabled in conversations that have accessed private files or documents.");
    }
    if (isProtected && rawTool && PROTECTED_MEMORY_WRITE_TOOLS.has(rawTool.name)) {
      throw new ToolError("Saving memories is disabled in conversations that have accessed private files or documents.");
    }
    const tool = this.find(name);
    if (!tool) throw new ToolError(`Tool "${name}" is not available.`);
    if (this.calls >= this.limits.maxToolCalls) {
      throw new ToolError("Tool call limit reached for this request. Answer the owner with the information you already have.");
    }
    const used = this.perTool.get(name) ?? 0;
    if (tool.maxCallsPerTurn !== undefined && used >= tool.maxCallsPerTurn) {
      throw new ToolError(`"${name}" was already used ${used} times in this request. Do not call it again.`);
    }
    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ToolError(`Invalid input${issue ? ` at "${issue.path.join(".")}": ${issue.message}` : ""}.`);
    }
    const signature = createHash("sha256").update(`${name}:${stableStringify(parsed.data)}`).digest("hex");
    const repeats = this.signatures.get(signature) ?? 0;
    if (repeats >= 1) {
      throw new ToolError("This exact call was already made in this request. Use the earlier result instead of repeating it.");
    }
    this.calls++;
    this.perTool.set(name, used + 1);
    this.signatures.set(signature, repeats + 1);
    // Persist mutating calls before dispatch. A failed/restarted attempt can replay a completed
    // receipt, and an interrupted call with no receipt must never be dispatched again blindly.
    const journal = tool.permission === "read" ? undefined : this.ctx.journal;
    const receipt = journal?.get(signature);
    if (receipt && callId) this.receipts.set(callId, `receipt-${signature}`);
    if (receipt === "uncertain") throw new ToolError("This action may already have run. Check your data before trying again.");
    if (receipt) {
      if (receipt.approvalId) {
        const approval = this.ctx.services.pendingActions.view(receipt.approvalId);
        if (callId && approval) this.approvals.set(callId, approval);
        return { status: approval?.status ?? "expired", action: approval?.summary, result: approval?.result, note: "This proposal already exists. Use its current status." };
      }
      if (receipt.planId) {
        const plan = this.ctx.services.taskPlans.get(receipt.planId);
        if (callId && plan) this.plans.set(callId, receipt.planId);
        return { status: plan?.status ?? "expired", plan_id: receipt.planId, note: "This plan was already proposed. Use its current status." };
      }
      return receipt.output;
    }
    // A regenerated model can vary the arguments of a write it previously made. An
    // unmatched repeat of that tool is ambiguous; a fresh owner message can authorize it.
    if (journal && (this.ctx.retryUncertain || this.ctx.retryWrites?.has(name))) {
      throw new ToolError("This retry cannot safely run a new version of an earlier action. Check the previous results and ask again in a new message if more changes are needed.");
    }
    if (tool.permission !== "destructive") {
      const label = tool.label(parsed.data);
      let claimed = false;
      const invoke = () => {
        tool.validate?.(parsed.data, this.ctx);
        if (journal) {
          journal.claim(signature, name, label);
          claimed = true;
          if (callId) this.receipts.set(callId, `receipt-${signature}`);
        }
        return tool.execute(parsed.data, this.ctx);
      };
      const complete = (result: unknown) => {
        const planId = name === "propose_task_plan" && result && typeof result === "object" && "plan_id" in result && typeof result.plan_id === "string" ? result.plan_id : undefined;
        if (callId && planId) this.plans.set(callId, planId);
        journal?.complete(signature, { output: result ?? null, planId });
        if (this.sealed) {
          this.ctx.onLateSettlement?.({
            signature,
            callId,
            name,
            label,
            status: "success",
            planId,
          });
        }
        return result;
      };
      try {
        if (journal && tool.atomic) {
          return this.ctx.services.db.transaction(() => {
            const result = invoke();
            if (result instanceof Promise) throw new Error("Atomic tools must be synchronous.");
            return complete(result);
          });
        }
        const result = invoke();
        return complete(result instanceof Promise ? await result : result);
      } catch (error) {
        // Only release this call's slot, without erasing concurrently reserved slots.
        if (error instanceof ToolError) this.perTool.set(name, Math.max(0, (this.perTool.get(name) ?? 1) - 1));
        if (this.sealed && (claimed || tool.permission === "read")) {
          const message =
            error instanceof ToolError
              ? error.message.slice(0, 300)
              : claimed
                ? "Execution failed with an uncertain outcome. Check your data before trying again."
                : "Execution failed.";
          this.ctx.onLateSettlement?.({
            signature,
            callId,
            name,
            label,
            status: "error",
            error: message,
          });
        }
        throw error;
      }
    }

    const conversationId = this.ctx.conversationId;
    if (!conversationId) throw new ToolError(`"${name}" needs the owner's approval and can only be used in chat.`);
    const prepared = tool.prepare(parsed.data, this.ctx);
    const version = targetVersion(tool, prepared.targetId, this.ctx);
    if (version === null) throw new ToolError("This item is no longer available.");
    return this.ctx.services.db.transaction(() => {
      journal?.claim(signature, name, tool.label(parsed.data));
      if (journal && callId) this.receipts.set(callId, `receipt-${signature}`);
      const action = this.ctx.services.pendingActions.create({
        conversation_id: conversationId,
        tool: tool.name,
        target_id: prepared.targetId,
        target_version: version,
        summary: prepared.summary,
        payload: prepared.payload === undefined ? null : JSON.stringify(prepared.payload),
        preview: prepared.preview ?? null,
      });
      if (callId) this.approvals.set(callId, action);
      const output = {
        status: "awaiting_owner_approval",
        action: prepared.summary,
        note: "Nothing has changed yet. The owner now sees an Approve button for exactly this action. Briefly tell them what you proposed. Do not call this tool again for the same item and do not claim it is done.",
      };
      journal?.complete(signature, { output, approvalId: action.id });
      return output;
    });
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/** SHA-256 of the target's snapshot, or null if the target no longer exists. */
function targetVersion(tool: DestructiveTool, targetId: string, ctx: ToolContext): string | null {
  const snapshot = tool.snapshot(targetId, ctx);
  if (snapshot === null || snapshot === undefined) return null;
  return createHash("sha256").update(stableStringify(snapshot)).digest("hex");
}

/**
 * Runs a destructive action the owner approved in the UI. The pending record is claimed
 * atomically first, so each action runs at most once, and only on the target that was shown:
 * if the target changed after the proposal (an edit, an import), the action fails instead.
 */
export async function runApprovedAction(tools: ToolDefinition[], ctx: ToolContext, actionId: string): Promise<PendingAction> {
  const pending = ctx.services.pendingActions;
  const stored = pending.get(actionId);
  if (!stored) throw new NotFoundError("This action no longer exists.");
  const tool = tools.find((t) => t.name === stored.tool);
  if (tool?.permission !== "destructive") throw new NotFoundError("This action no longer exists.");
  if (!pending.claim(actionId)) {
    const status = pending.view(actionId)?.status;
    throw new AppError(
      "CONFLICT",
      status === "expired" ? "This request expired. Ask again to get a new one." : "This action was already handled.",
      undefined,
      undefined,
      status === "expired" ? "ACTION_EXPIRED" : "ACTION_ALREADY_HANDLED",
    );
  }
  try {
    const commit = () => {
      if (tool.external && ctx.services.conversations.isDocumentProtected(stored.conversation_id)) {
        throw new ToolError("External actions are disabled in conversations that have accessed private files or documents.");
      }
      const version = targetVersion(tool, stored.target_id, ctx);
      if (version === null) throw new ToolError("This item no longer exists.");
      if (!stored.target_version || version !== stored.target_version) {
        throw new ToolError("This item changed after it was proposed, so nothing was done. Ask again to get a new approval.");
      }
      const payload = stored.payload === null ? undefined : JSON.parse(stored.payload);
      if (payload !== undefined && tool.external && !tool.input.safeParse(payload).success) {
        throw new ToolError("This tool's inputs changed after it was proposed, so nothing was sent. Ask again to get a new approval.");
      }
      return tool.commit(stored.target_id, ctx, payload);
    };
    if (tool.atomic) {
      ctx.services.db.transaction(() => {
        const result = commit();
        if (result instanceof Promise) throw new Error("Atomic approval commits must be synchronous.");
        pending.markApproved(actionId);
      });
    } else {
      // No await between snapshot verification and invoking the mutation. Network tools
      // additionally recheck their destination and permission at the point of dispatch.
      const execution = commit();
      const outcome = execution instanceof Promise ? await execution : execution;
      const result = tool.external && outcome && typeof outcome === "object" && "external_result" in outcome && typeof outcome.external_result === "string" ? outcome.external_result : undefined;
      pending.markApproved(actionId, result);
    }
  } catch (error) {
    pending.markFailed(actionId, error instanceof ToolError ? error.message : "The action failed.");
    if (!(error instanceof ToolError)) console.error("Approved action failed", error);
  }
  const action = pending.view(actionId);
  if (!action) throw new NotFoundError("This action no longer exists.");
  return action;
}
