import { z } from "zod";
import type { ChatMessage } from "@talorys/shared";
import { contextLimitError, estimateContextTokens, type ModelMessage, type ProviderTool } from "../ai/provider";
import { asModelMessage, buildContextWindow, safeClip, type SummaryCursor } from "./memory";

/** Small safety allowance for minor provider JSON wrapper differences. */
const FRAMING_MARGIN = 16;
/** Maximum share of distributable context reserved to protect recent conversation history from large tool schemas. */
const HISTORY_PROTECTION_SHARE = 0.35;
/** Maximum share of post-mandatory context reserved for subsequent tool-result payloads. */
const TOOL_RESULT_RESERVE_SHARE = 0.15;
const MAX_TOOL_RESULT_RESERVE = 300;

export interface SerializedProviderTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

export function serializeProviderTool(tool: ProviderTool): SerializedProviderTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: z.toJSONSchema(tool.inputSchema, { unrepresentable: "any" }),
    },
  };
}

/**
 * Estimates total provider input tokens using the exact JSON payload shape checked by the
 * Workers AI binding (`{ messages: [{ role: "system", ... }, ...messages], tools }`).
 */
export function estimateProviderInputTokens(
  system: string,
  messages: readonly ModelMessage[],
  tools: readonly SerializedProviderTool[] = [],
): number {
  const payload =
    tools.length > 0
      ? { messages: [{ role: "system", content: system }, ...messages], tools }
      : { messages: [{ role: "system", content: system }, ...messages] };
  return estimateContextTokens(JSON.stringify(payload));
}

export interface FittedTools {
  tools: ProviderTool[];
  serializedTools: SerializedProviderTool[];
  usedTokens: number;
}

/**
 * Deterministically selects tools in priority order (built-in first, then external)
 * while staying within `budget` tokens, accounting for full serialized JSON schema cost.
 */
export function fitProviderTools(tools: readonly ProviderTool[], budget: number): FittedTools {
  if (budget <= 0 || tools.length === 0) {
    return { tools: [], serializedTools: [], usedTokens: 0 };
  }
  const selected: ProviderTool[] = [];
  const serializedTools: SerializedProviderTool[] = [];
  let usedTokens = 0;

  for (const tool of tools) {
    const schema = serializeProviderTool(tool);
    const candidateCost = estimateContextTokens(JSON.stringify(schema)) + 4;
    if (usedTokens + candidateCost > budget) continue;
    serializedTools.push(schema);
    const actualArrayCost = estimateContextTokens(JSON.stringify(serializedTools)) + 8;
    if (actualArrayCost > budget) {
      serializedTools.pop();
      continue;
    }
    selected.push(tool);
    usedTokens = actualArrayCost;
  }

  return { tools: selected, serializedTools, usedTokens };
}

export interface RetryReceiptSummary {
  tool: string;
  label: string;
  status: string;
  outcome: unknown;
}

const RETRY_RECEIPTS_HEADER =
  "\n\nThis is a retry of the same owner message. Completed writes already took effect; reuse their receipts. Do not repeat them with different arguments. Proposals have the current status recorded below. Check uncertain actions before making changes.";

/**
 * Formats retry receipts for the system prompt within a character budget.
 * Compacts verbose tool outputs before truncating so every tool status and approval/plan state survives.
 */
export function formatRetryReceiptsNote(receipts: readonly RetryReceiptSummary[], maxChars = 3000): string {
  const prefix = `${RETRY_RECEIPTS_HEADER} Previous execution receipts (data):\n`;
  if (receipts.length === 0) return RETRY_RECEIPTS_HEADER;
  const full = JSON.stringify(receipts);
  if (full.length <= maxChars) return `${prefix}${full}`;

  // Compact individual outcomes before clipping the overall JSON.
  const compacted = receipts.map((r) => {
    const outcomeText = typeof r.outcome === "string" ? r.outcome : JSON.stringify(r.outcome);
    return {
      tool: r.tool,
      label: safeClip(r.label, 80),
      status: r.status,
      outcome: outcomeText ? safeClip(outcomeText, 160) : null,
    };
  });
  const compactJson = JSON.stringify(compacted);
  if (compactJson.length <= maxChars) return `${prefix}${compactJson}`;
  return `${prefix}${safeClip(compactJson, Math.max(0, maxChars))}`;
}

/**
 * Builds the retry system suffix so it never pushes `baseSystem + latestMessage` past `maxContextTokens`.
 */
export function buildBoundedRetrySuffix(
  baseSystem: string,
  latestMessage: ModelMessage,
  receipts: readonly RetryReceiptSummary[],
  maxContextTokens: number,
): string {
  const withDefault = formatRetryReceiptsNote(receipts, 3000);
  if (estimateProviderInputTokens(baseSystem + withDefault, [latestMessage], []) + FRAMING_MARGIN <= maxContextTokens) {
    return withDefault;
  }
  // If tight, reserve at most 25% of remaining post-base budget (or whatever fits) for receipt data.
  const headerOnly = RETRY_RECEIPTS_HEADER;
  if (estimateProviderInputTokens(baseSystem + headerOnly, [latestMessage], []) > maxContextTokens) {
    return headerOnly;
  }
  let lo = 0;
  let hi = 3000;
  let best = headerOnly;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = formatRetryReceiptsNote(receipts, mid);
    if (estimateProviderInputTokens(baseSystem + candidate, [latestMessage], []) + FRAMING_MARGIN <= maxContextTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Fits an updated conversation summary into the system prompt without truncating safety rules
 * or the latest owner message when a small configured context limit cannot accommodate full growth.
 */
export function fitSummaryIntoSystem(
  buildSystem: (summary: string | null) => string,
  summary: string | null,
  latestMessage: ModelMessage,
  maxContextTokens: number,
): string {
  const full = buildSystem(summary);
  if (!summary || estimateProviderInputTokens(full, [latestMessage], []) + FRAMING_MARGIN <= maxContextTokens) {
    return full;
  }
  const withoutSummary = buildSystem(null);
  if (estimateProviderInputTokens(withoutSummary, [latestMessage], []) > maxContextTokens) {
    return full;
  }
  let lo = 0;
  let hi = summary.length;
  let best = withoutSummary;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const clipped = safeClip(summary, mid);
    const candidate = buildSystem(clipped || null);
    if (estimateProviderInputTokens(candidate, [latestMessage], []) + FRAMING_MARGIN <= maxContextTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Exact input budget for `summarizationPrompt` so the summary call passes binding validation. */
export function summaryInputBudget(summarySystem: string, maxContextTokens: number): number {
  const baseOverhead = estimateProviderInputTokens(summarySystem, [{ role: "user", content: "" }], []) + FRAMING_MARGIN;
  return Math.max(0, maxContextTokens - baseOverhead);
}

export interface ChatContextInput {
  maxContextTokens: number;
  system: string;
  history: ChatMessage[];
  cursor: SummaryCursor;
  tools: readonly ProviderTool[];
  /** True when `history` was already filtered by `(created_at, rowid)` against `cursor` in SQLite. */
  prefiltered?: boolean;
}

export interface ChatContextAllocation {
  messages: ModelMessage[];
  overflow: ChatMessage[];
  overflowStartOffset: number;
  /** ID of the oldest chat message included in `messages`. */
  oldestKeptMessageId: string | null;
  tools: ProviderTool[];
  serializedTools: SerializedProviderTool[];
  estimatedInputTokens: number;
  historyBudget: number;
  toolBudget: number;
  toolResultReserve: number;
}

/**
 * Deterministic, bounded context allocation for a chat turn:
 *  1. Reserves mandatory context (system prompt + latest owner message).
 *  2. Protects a bounded share of remaining budget for recent conversation history so large tool schemas
 *     cannot wipe out all conversation history.
 *  3. Selects tools deterministically within the tool budget.
 *  4. Computes the actual history window and overflow after tool schemas and reserved tool-result capacity.
 *  5. Validates the final estimated provider input against `maxContextTokens` before dispatch.
 */
export function allocateChatContext(input: ChatContextInput): ChatContextAllocation {
  const { maxContextTokens, system, history, cursor, tools, prefiltered } = input;
  const windowOpts = prefiltered ? { prefiltered: true } : undefined;
  if (history.length === 0) throw contextLimitError();

  const latestChat = history[history.length - 1]!;
  const latestMessage = asModelMessage(latestChat);
  const mandatoryExact = estimateProviderInputTokens(system, [latestMessage], []);
  if (mandatoryExact > maxContextTokens) throw contextLimitError();

  const remaining = Math.max(0, maxContextTokens - mandatoryExact - FRAMING_MARGIN);
  const toolResultReserve = tools.length > 0 ? Math.min(MAX_TOOL_RESULT_RESERVE, Math.floor(remaining * TOOL_RESULT_RESERVE_SHARE)) : 0;
  const distributable = Math.max(0, remaining - toolResultReserve);

  // Measure eligible prior history (everything unsummarized before the latest message) so we only
  // protect as much history floor as actually exists.
  const maxPriorWindow = buildContextWindow(history, maxContextTokens, cursor.createdAt, cursor.messageId, cursor.offset, windowOpts);
  const priorMessages = maxPriorWindow.messages.slice(0, -1);
  const priorHistoryTokens = priorMessages.length > 0 ? estimateContextTokens(JSON.stringify(priorMessages)) + 4 : 0;
  const historyFloor = Math.min(priorHistoryTokens, Math.floor(distributable * HISTORY_PROTECTION_SHARE));
  const toolBudget = Math.max(0, distributable - historyFloor);

  const fitted = fitProviderTools(tools, toolBudget);
  const selectedTools = [...fitted.tools];
  const selectedSchemas = [...fitted.serializedTools];

  const actualReserve = selectedTools.length > 0 ? toolResultReserve : 0;
  const latestMessageCost = estimateContextTokens(JSON.stringify(latestMessage)) + 4;
  const baseWithTools = estimateProviderInputTokens(system, [], selectedSchemas);
  let historyBudget = Math.max(latestMessageCost, maxContextTokens - baseWithTools - actualReserve - FRAMING_MARGIN);

  let window = buildContextWindow(history, historyBudget, cursor.createdAt, cursor.messageId, cursor.offset, windowOpts);
  if (!window.messages.length) throw contextLimitError();

  // Final exact validation: tighten history first (moving dropped messages accurately into overflow),
  // then drop trailing tools if needed. Never truncate the latest owner message.
  while (
    window.messages.length > 1
    && estimateProviderInputTokens(system, window.messages, selectedSchemas) > maxContextTokens
  ) {
    const excess = estimateProviderInputTokens(system, window.messages, selectedSchemas) - maxContextTokens;
    const nextBudget = Math.max(latestMessageCost, historyBudget - Math.max(excess, 16));
    if (nextBudget === historyBudget) {
      // Latest message + 1 historical message still barely over: fall back to latest message only.
      window = buildContextWindow(history, latestMessageCost, cursor.createdAt, cursor.messageId, cursor.offset, windowOpts);
      break;
    }
    historyBudget = nextBudget;
    window = buildContextWindow(history, historyBudget, cursor.createdAt, cursor.messageId, cursor.offset, windowOpts);
  }

  while (
    selectedTools.length > 0
    && estimateProviderInputTokens(system, window.messages, selectedSchemas) > maxContextTokens
  ) {
    selectedTools.pop();
    selectedSchemas.pop();
  }

  const estimatedInputTokens = estimateProviderInputTokens(system, window.messages, selectedSchemas);
  if (estimatedInputTokens > maxContextTokens || window.messages.length === 0) {
    throw contextLimitError();
  }

  return {
    messages: window.messages,
    overflow: window.overflow,
    overflowStartOffset: window.overflowStartOffset,
    oldestKeptMessageId: window.oldestKeptMessageId,
    tools: selectedTools,
    serializedTools: selectedSchemas,
    estimatedInputTokens,
    historyBudget,
    toolBudget,
    toolResultReserve: selectedTools.length > 0 ? actualReserve : 0,
  };
}

/** Allocates tool schemas for a single-turn scheduled prompt within `maxContextTokens`. */
export function allocateScheduledContext(
  system: string,
  prompt: string,
  tools: readonly ProviderTool[],
  maxContextTokens: number,
): { tools: ProviderTool[]; estimatedInputTokens: number } {
  const userMessage: ModelMessage = { role: "user", content: prompt };
  const mandatoryExact = estimateProviderInputTokens(system, [userMessage], []);
  if (mandatoryExact > maxContextTokens) throw contextLimitError();

  const remaining = Math.max(0, maxContextTokens - mandatoryExact - FRAMING_MARGIN);
  const reserve = tools.length > 0 ? Math.min(MAX_TOOL_RESULT_RESERVE, Math.floor(remaining * 0.25)) : 0;
  const fitted = fitProviderTools(tools, Math.max(0, remaining - reserve));
  const selectedTools = [...fitted.tools];
  const selectedSchemas = [...fitted.serializedTools];

  while (
    selectedTools.length > 0
    && estimateProviderInputTokens(system, [userMessage], selectedSchemas) > maxContextTokens
  ) {
    selectedTools.pop();
    selectedSchemas.pop();
  }

  const estimatedInputTokens = estimateProviderInputTokens(system, [userMessage], selectedSchemas);
  if (estimatedInputTokens > maxContextTokens) throw contextLimitError();
  return { tools: selectedTools, estimatedInputTokens };
}
