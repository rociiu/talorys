import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ChatMessage, ToolActivity } from "@talorys/shared";
import type { TalorysAgent } from "../src/agent/talorys-agent";
import { AgentRunner, recoverInterruptedTurns } from "../src/agent/runner";
import { ToolJournal } from "../src/agent/tool-journal";
import { buildFallbackResponse } from "../src/agent/fallback";
import { allocateChatContext, estimateProviderInputTokens, serializeProviderTool } from "../src/agent/context-budget";
import { buildContextWindow, SUMMARIZE_THRESHOLD, summarizationPrompt } from "../src/agent/memory";
import { MockAIProvider } from "../src/ai/mock";
import { type AgentEvent, estimateContextTokens, type ProviderTool, type ToolRequest } from "../src/ai/provider";
import { prepareStepBudget } from "../src/ai/workers-ai";
import { meteredBinding } from "../src/ai/workers-ai-usage";
import { Database } from "../src/db/database";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate, schemaVersion } from "../src/db/migrations";
import { ALL_TOOLS, runApprovedAction, type ToolDefinition } from "../src/tools";
import { inAgent } from "./helpers";

const signal = () => new AbortController().signal;

async function runTurn(
  runner: AgentRunner,
  opts: { conversationId?: string; message?: string; retry?: boolean; signal?: AbortSignal },
) {
  const events = [];
  for await (const event of runner.chat({
    conversationId: opts.conversationId,
    message: opts.message ?? "do it",
    retry: opts.retry,
    signal: opts.signal ?? signal(),
  })) {
    events.push(event);
  }
  return events;
}

async function freshDo<R>(fn: (agent: TalorysAgent, state: DurableObjectState) => R | Promise<R>): Promise<R> {
  const stub = await getAgentByName(
    (env as unknown as { TalorysAgent: DurableObjectNamespace<TalorysAgent> }).TalorysAgent,
    `hardening-${crypto.randomUUID().slice(0, 12)}`,
  );
  return runInDurableObject(stub, async (agent: TalorysAgent, state: DurableObjectState) => fn(agent, state));
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeChatMessage(overrides: Partial<ChatMessage> & { id: string; content: string }): ChatMessage {
  return {
    conversation_id: "c1",
    role: "user",
    tools: [],
    status: "complete",
    error: null,
    created_at: "2026-01-01T00:00:00.000Z",
    source: "chat",
    ...overrides,
  };
}

describe("1. durable legacy retry protection", () => {
  it("survives upgrade, retry replacement, runtime restart, recovery, and repeated retries without duplicating mutations", async () => {
    await freshDo(async (agent, state) => {
      const db = new Database(state.storage);
      // Simulate upgrading from a pre-receipt v17 schema with a legacy failed reply containing a completed write.
      db.run(`DROP TABLE IF EXISTS tal_chat_turn_uncertainty`);
      db.run(`DROP TABLE IF EXISTS tal_chat_turns`);
      db.run(`DROP TABLE IF EXISTS tal_chat_tool_runs`);
      db.run(`UPDATE tal_schema SET version = 17 WHERE id = 1`);

      const conversation = agent.services.conversations.create("Legacy recovery");
      const user = agent.services.conversations.addMessage({
        conversation_id: conversation.id,
        role: "user",
        content: "create task legacy",
      });
      const existingTask = agent.services.tasks.create({ title: "Legacy completed task" });
      const legacyTools: ToolActivity[] = [
        { id: "legacy-call-1", name: "create_task", label: "Adding task “Legacy completed task”", status: "success" },
      ];
      agent.services.conversations.addMessage({
        conversation_id: conversation.id,
        role: "assistant",
        content: "",
        tools: legacyTools,
        status: "error",
        error: "Provider crashed after tool execution",
      });

      // Upgrade to current schema.
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

      // Start retrying and simulate a DO crash right after the previous reply is replaced (`start` event).
      let providerCalls = 0;
      const writeProvider = new MockAIProvider(0);
      writeProvider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        providerCalls++;
        yield { type: "tool-start", id: "dup", name: "create_task", input: { title: "Legacy completed task" } };
        const output = await req.tools.find((t) => t.name === "create_task")!.execute({ title: "Legacy completed task" }, "dup");
        yield { type: "tool-end", id: "dup", name: "create_task", output };
        yield { type: "text", delta: "Created again" };
      };

      const gen = new AgentRunner(agent.services, writeProvider).chat({
        conversationId: conversation.id,
        message: "create task legacy",
        retry: true,
        signal: signal(),
      });
      const firstEvent = await gen.next();
      expect(firstEvent.value?.type).toBe("start");
      // Abandon the generator without finishing (simulates immediate DO eviction/restart mid-turn).
      // Verify the uncertainty marker was already durably persisted in the same transaction as deletion.
      const persistedUncertainty = new ToolJournal(db, user.id).uncertainty();
      expect(persistedUncertainty).not.toBeNull();
      expect(persistedUncertainty?.tools).toHaveLength(1);
      expect(persistedUncertainty?.tools[0]?.name).toBe("create_task");

      // Startup recovery reconstructs the interrupted response with legacy tool evidence intact.
      expect(recoverInterruptedTurns(agent.services)).toBe(1);
      const recovered = agent.services.conversations.lastMessage(conversation.id);
      expect(recovered?.status).toBe("error");
      expect(recovered?.tools).toHaveLength(1);
      expect(recovered?.tools[0]?.name).toBe("create_task");
      expect(recovered?.error).toContain("before execution receipts were available");

      // Retry again after recovery: must still refuse without calling provider or duplicating the task.
      const retryAfterRecovery = await runTurn(new AgentRunner(agent.services, writeProvider), {
        conversationId: conversation.id,
        retry: true,
      });
      expect(retryAfterRecovery.at(-1)).toMatchObject({
        type: "done",
        message: { status: "error", tools: [{ name: "create_task", status: "success" }] },
      });

      // Repeated restart + cancellation + timeout + retry must still never execute a duplicate mutation.
      const cancelController = new AbortController();
      cancelController.abort();
      await runTurn(new AgentRunner(agent.services, writeProvider), {
        conversationId: conversation.id,
        retry: true,
        signal: cancelController.signal,
      });
      const timeoutController = new AbortController();
      timeoutController.abort(new DOMException("deadline", "TimeoutError"));
      await runTurn(new AgentRunner(agent.services, writeProvider), {
        conversationId: conversation.id,
        retry: true,
        signal: timeoutController.signal,
      });
      // Another simulated crash mid-retry + recovery + retry:
      const gen2 = new AgentRunner(agent.services, writeProvider).chat({
        conversationId: conversation.id,
        message: "create task legacy",
        retry: true,
        signal: signal(),
      });
      await gen2.next();
      expect(recoverInterruptedTurns(agent.services)).toBe(1);
      const finalRetry = await runTurn(new AgentRunner(agent.services, writeProvider), {
        conversationId: conversation.id,
        retry: true,
      });
      expect(finalRetry.at(-1)).toMatchObject({ type: "done", message: { status: "error" } });
      expect(providerCalls).toBe(0);
      expect(agent.services.tasks.list({ q: existingTask.title })).toHaveLength(1);

      // Sending a fresh owner message clears stale uncertainty and allows new mutations.
      const freshEvents = await runTurn(new AgentRunner(agent.services, writeProvider), {
        conversationId: conversation.id,
        message: "create a new task now",
        retry: false,
      });
      expect(freshEvents.at(-1)).toMatchObject({ type: "done", message: { status: "complete" } });
      expect(providerCalls).toBe(1);
      expect(new ToolJournal(db, user.id).uncertainty()).toBeNull();
    });
  });

  it("handles legacy pending approvals, cancelled proposals, uncertain external operations, and deletion cleanup", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      let providerCalls = 0;
      const okProvider = new MockAIProvider(0);
      okProvider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        providerCalls++;
        yield { type: "text", delta: "Retried cleanly" };
      };

      // A. Legacy pending approval -> blocked conservatively and survives restart.
      const convPending = s.conversations.create("Legacy pending approval");
      const userPending = s.conversations.addMessage({ conversation_id: convPending.id, role: "user", content: "delete task" });
      const pendingAction = s.pendingActions.create({
        conversation_id: convPending.id,
        tool: "delete_task",
        target_id: "t1",
        target_version: "v1",
        summary: "Delete task “Old”",
        payload: null,
      });
      s.conversations.addMessage({
        conversation_id: convPending.id,
        role: "assistant",
        content: "",
        tools: [{ id: "leg-a1", name: "delete_task", label: "Proposing", status: "success", approval: pendingAction }],
        status: "error",
        error: "Interrupted",
      });
      const pendingRetry = await runTurn(new AgentRunner(s, okProvider), { conversationId: convPending.id, retry: true });
      expect(pendingRetry.at(-1)).toMatchObject({ type: "done", message: { status: "error" } });
      expect(providerCalls).toBe(0);
      expect(new ToolJournal(s.db, userPending.id).uncertainty()).not.toBeNull();

      // Deleting the conversation removes all associated private execution metadata.
      s.conversations.delete(convPending.id);
      expect(s.db.all(`SELECT * FROM tal_chat_turn_uncertainty WHERE user_message_id = ?`, userPending.id)).toHaveLength(0);
      expect(s.db.all(`SELECT * FROM tal_pending_actions WHERE conversation_id = ?`, convPending.id)).toHaveLength(0);

      // B. Legacy cancelled proposal (approval & plan) -> safe to retry.
      const convCancelled = s.conversations.create("Legacy cancelled proposal");
      s.conversations.addMessage({ conversation_id: convCancelled.id, role: "user", content: "delete task" });
      const cancelledAction = s.pendingActions.create({
        conversation_id: convCancelled.id,
        tool: "delete_task",
        target_id: "t2",
        target_version: "v2",
        summary: "Delete task “Cancelled”",
        payload: null,
      });
      s.pendingActions.resolve(cancelledAction.id, "cancelled");
      // Intentionally store stale "pending" on the message to prove reconciliation checks persisted state.
      s.conversations.addMessage({
        conversation_id: convCancelled.id,
        role: "assistant",
        content: "",
        tools: [{ id: "leg-a2", name: "delete_task", label: "Proposing", status: "success", approval: cancelledAction }],
        status: "error",
        error: "Interrupted",
      });
      const cancelledRetry = await runTurn(new AgentRunner(s, okProvider), { conversationId: convCancelled.id, retry: true });
      expect(cancelledRetry.at(-1)).toMatchObject({ type: "done", message: { status: "complete", content: "Retried cleanly" } });
      expect(providerCalls).toBe(1);

      // C. Legacy uncertain external MCP operation -> blocked conservatively even after restart.
      const convExternal = s.conversations.create("Legacy external MCP");
      const userExt = s.conversations.addMessage({ conversation_id: convExternal.id, role: "user", content: "create issue" });
      s.conversations.addMessage({
        conversation_id: convExternal.id,
        role: "assistant",
        content: "",
        tools: [
          {
            id: "leg-ext-1",
            name: "mcp_tracker_create_issue",
            label: "Create issue · Tracker",
            status: "error",
            error: "The MCP server took too long to respond. It may or may not have run on the server: check there before asking again.",
          },
        ],
        status: "error",
        error: "Interrupted",
      });
      const extRetry = await runTurn(new AgentRunner(s, okProvider), { conversationId: convExternal.id, retry: true });
      expect(extRetry.at(-1)).toMatchObject({ type: "done", message: { status: "error" } });
      expect(providerCalls).toBe(1);
      expect(new ToolJournal(s.db, userExt.id).uncertainty()).not.toBeNull();

      // Deleting the user message directly cleans up its uncertainty marker.
      s.conversations.deleteMessage(userExt.id);
      expect(s.db.all(`SELECT * FROM tal_chat_turn_uncertainty WHERE user_message_id = ?`, userExt.id)).toHaveLength(0);
    });
  });

  it("preserves imported-message retry restrictions", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      const conv = s.conversations.create("Imported");
      s.db.run(
        `INSERT INTO tal_messages (id, conversation_id, role, content, tools, status, error, created_at, source) VALUES (?, ?, 'user', 'imported prompt', '[]', 'complete', NULL, ?, 'import')`,
        crypto.randomUUID(),
        conv.id,
        new Date().toISOString(),
      );
      await expect(
        runTurn(new AgentRunner(s, new MockAIProvider(0)), { conversationId: conv.id, retry: true }),
      ).rejects.toThrow(/backup can't be retried/);
    });
  });
});

describe("2. outcome-aware fallback responses", () => {
  it("reflects every approval, task plan, mutation, failure, uncertainty, and mixed state accurately", () => {
    const readOnlyTools = new Set(["list_tasks", "search"]);
    const baseApproval = { id: "a1", summary: "Delete task", error: null, expires_at: "2099-01-01T00:00:00.000Z" };
    const basePlan = {
      id: "p1",
      conversation_id: "c1",
      revision: 1,
      plan: { title: "Launch", description: "", project: { mode: "none" as const }, tasks: [] },
      expires_at: "2099-01-01T00:00:00.000Z",
      confirmed_at: null,
      result: null,
    };

    expect(buildFallbackResponse({ tools: [], readOnlyTools })).toContain("wasn't able to produce a response");
    expect(
      buildFallbackResponse({
        tools: [{ id: "r1", name: "list_tasks", label: "Checking tasks", status: "success" }],
        readOnlyTools,
      }),
    ).not.toBe("Done.");

    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "pending" } }],
      }),
    ).toBe("I've proposed an action for your approval.");
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "executing" } }],
      }),
    ).toContain("currently executing");
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "approved" } }],
      }),
    ).toMatch(/approved action has completed/i);
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "cancelled" } }],
      }),
    ).toMatch(/cancelled/i);
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "expired" } }],
      }),
    ).toMatch(/expired/i);
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "delete_task", label: "Delete", status: "success", approval: { ...baseApproval, status: "failed", error: "Target changed" } }],
      }),
    ).toMatch(/failed/i);

    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "propose_task_plan", label: "Plan", status: "success", plan: { ...basePlan, status: "pending" } }],
      }),
    ).toContain("proposed a plan");
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "propose_task_plan", label: "Plan", status: "success", plan: { ...basePlan, status: "confirmed" } }],
      }),
    ).toMatch(/confirmed/i);
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "propose_task_plan", label: "Plan", status: "success", plan: { ...basePlan, status: "cancelled" } }],
      }),
    ).toMatch(/cancelled/i);
    expect(
      buildFallbackResponse({
        tools: [{ id: "1", name: "propose_task_plan", label: "Plan", status: "success", plan: { ...basePlan, status: "expired" } }],
      }),
    ).toMatch(/expired/i);

    expect(
      buildFallbackResponse({
        tools: [
          { id: "t1", name: "create_task", label: "Task 1", status: "success" },
          { id: "t2", name: "create_task", label: "Task 2", status: "success" },
        ],
        readOnlyTools,
      }),
    ).toBe("Completed 2 actions.");

    // Mixed successful + uncertain MUST NOT claim "Done." and must surface uncertainty.
    const mixedUncertain = buildFallbackResponse({
      tools: [
        { id: "t1", name: "create_task", label: "Task 1", status: "success" },
        { id: "t2", name: "create_reminder", label: "Reminder", status: "error", error: "Execution outcome is uncertain." },
      ],
      uncertainToolIds: new Set(["t2"]),
      readOnlyTools,
    });
    expect(mixedUncertain).not.toBe("Done.");
    expect(mixedUncertain).toContain("1 action completed");
    expect(mixedUncertain).toContain("uncertain outcome");

    // Mixed pending + completed approvals.
    const mixedApprovals = buildFallbackResponse({
      tools: [
        { id: "a1", name: "delete_task", label: "Del 1", status: "success", approval: { ...baseApproval, id: "a1", status: "approved" } },
        { id: "a2", name: "delete_task", label: "Del 2", status: "success", approval: { ...baseApproval, id: "a2", status: "pending" } },
      ],
      readOnlyTools,
    });
    expect(mixedApprovals).toContain("1 approved action completed");
    expect(mixedApprovals).toContain("1 action is awaiting your approval");
  });

  it("uses reconciled persisted approval and task plan statuses on empty retry responses", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      const silentProvider = new MockAIProvider(0);
      silentProvider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {};

      // 1. Approved action followed by empty retry response.
      const convApproved = s.conversations.create("Approved empty retry");
      const task = s.tasks.create({ title: "Approve then empty retry" });
      const proposeFail = new MockAIProvider(0);
      proposeFail.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        yield { type: "tool-start", id: "d1", name: "delete_task", input: { task: task.id } };
        const output = await req.tools.find((t) => t.name === "delete_task")!.execute({ task: task.id }, "d1");
        yield { type: "tool-end", id: "d1", name: "delete_task", output };
        throw new Error("Provider failed after proposing");
      };
      const first = await runTurn(new AgentRunner(s, proposeFail), { conversationId: convApproved.id });
      const approvalId = (first.at(-1) as { message: ChatMessage }).message.tools[0]!.approval!.id;
      const approved = await runApprovedAction(ALL_TOOLS, { services: s, timezone: "UTC", mode: "chat" }, approvalId);
      expect(approved.status).toBe("approved");

      const retryApproved = await runTurn(new AgentRunner(s, silentProvider), { conversationId: convApproved.id, retry: true });
      const approvedMsg = (retryApproved.at(-1) as { message: ChatMessage }).message;
      expect(approvedMsg.status).toBe("complete");
      expect(approvedMsg.content).toMatch(/approved action has completed/i);
      expect(approvedMsg.content).not.toMatch(/for your approval/i);

      // 2. Confirmed task plan followed by empty retry response.
      const convPlan = s.conversations.create("Confirmed plan empty retry");
      const planFail = new MockAIProvider(0);
      planFail.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const input = { title: "Ship v1", tasks: [{ title: "Write tests" }, { title: "Deploy" }] };
        yield { type: "tool-start", id: "p1", name: "propose_task_plan", input };
        const output = await req.tools.find((t) => t.name === "propose_task_plan")!.execute(input, "p1");
        yield { type: "tool-end", id: "p1", name: "propose_task_plan", output };
        throw new Error("Provider failed after plan");
      };
      const planFirst = await runTurn(new AgentRunner(s, planFail), { conversationId: convPlan.id });
      const draft = (planFirst.at(-1) as { message: ChatMessage }).message.tools[0]!.plan!;
      s.taskPlans.confirm(convPlan.id, draft.id, draft.revision, draft.plan, "UTC");

      const retryPlan = await runTurn(new AgentRunner(s, silentProvider), { conversationId: convPlan.id, retry: true });
      const planMsg = (retryPlan.at(-1) as { message: ChatMessage }).message;
      expect(planMsg.status).toBe("complete");
      expect(planMsg.content).toMatch(/confirmed/i);
      expect(planMsg.content).not.toMatch(/review/i);
    });
  });
});

describe("3. context allocation and summarization ordering", () => {
  it("triggers summarization when large MCP tool schemas displace conversation history, while protecting recent history", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 2200, maxAiRequestsPerDay: 50 } });
      const conv = s.conversations.create("Large MCP schema test");

      // Populate 14 historical messages (~1,200 tokens total — fits WITHOUT large MCP tool schemas
      // in a 2,200-token context, but overflows >= SUMMARIZE_THRESHOLD once MCP schemas are allocated).
      for (let i = 0; i < 14; i++) {
        s.conversations.addMessage({
          conversation_id: conv.id,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Historical turn ${i}: ${"detailed project context ".repeat(14)}`,
        });
      }

      // Build large external MCP tools.
      const largeExternalTools: ToolDefinition[] = Array.from({ length: 4 }, (_, i) => ({
        name: `mcp_srv_tool_${i}`,
        description: `External tool ${i}: ${"detailed schema documentation ".repeat(25)}`,
        permission: "read",
        external: { source: "srv" },
        input: z.object({
          query: z.string().describe("Search query " + "x".repeat(200)),
          filter: z.string().optional().describe("Filter expression " + "y".repeat(200)),
        }),
        label: () => `MCP ${i}`,
        execute: () => ({ ok: true }),
      }));

      let summaryCalls = 0;
      let capturedReq: ToolRequest | null = null;
      const provider = new MockAIProvider(0);
      provider.generate = async (req) => {
        summaryCalls++;
        expect(estimateProviderInputTokens(req.system, req.messages, [])).toBeLessThanOrEqual(2200);
        return {
          text: "Summary of earlier turns 0 through 10.",
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 50 }, outputTokens: { reported: 0, estimated: 20 }, cachedInputTokens: 0 },
        };
      };
      provider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        capturedReq = req;
        yield { type: "text", delta: "Answered within budget" };
      };

      const events = await runTurn(new AgentRunner(s, provider, undefined, largeExternalTools), {
        conversationId: conv.id,
        message: "What was the latest update?",
      });
      expect(events.at(-1)).toMatchObject({ type: "done", message: { status: "complete" } });
      expect(summaryCalls).toBe(1);
      expect(capturedReq).not.toBeNull();
      const serializedTools = capturedReq!.tools.map(serializeProviderTool);
      expect(estimateProviderInputTokens(capturedReq!.system, capturedReq!.messages, serializedTools)).toBeLessThanOrEqual(2200);
      // Recent conversation history must still be protected (more than just the latest owner message).
      expect(capturedReq!.messages.length).toBeGreaterThan(1);
      expect(capturedReq!.system).toContain("Summary of earlier turns 0 through 10.");
    });
  });

  it("handles small context limits, numerous tools, large retry receipts, multilingual/escaped content, and oversized latest messages", () => {
    const system = "System rules with safety and approval requirements.\n中文指令和表情符号 🚀🔒";
    const history: ChatMessage[] = Array.from({ length: 12 }, (_, i) =>
      makeChatMessage({
        id: `m-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i} 中文测试 🎉 "quoted"\nline`,
        created_at: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
      }),
    );
    const tools: ProviderTool[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `builtin_${i}`,
        description: `Built-in tool ${i} with "quotes" and\nnewlines`,
        inputSchema: z.object({ value: z.string() }),
        execute: async () => ({}),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `mcp_ext_${i}`,
        description: `External tool ${i} ${"描述信息🚀 ".repeat(15)}`,
        inputSchema: z.object({ payload: z.string().describe("参数 " + "x".repeat(120)) }),
        execute: async () => ({}),
      })),
    ];

    // Small context limit (1000 tokens): succeeds deterministically and keeps built-ins ahead of external tools.
    const small = allocateChatContext({
      maxContextTokens: 1000,
      system,
      history,
      cursor: { createdAt: null, messageId: null, offset: null },
      tools,
    });
    expect(small.estimatedInputTokens).toBeLessThanOrEqual(1000);
    expect(small.messages.at(-1)?.content).toBe(history.at(-1)!.content);
    expect(small.messages.length).toBeGreaterThan(1);
    if (small.tools.some((t) => t.name.startsWith("mcp_"))) {
      expect(small.tools[0]?.name).toBe("builtin_0");
    }

    // Oversized latest owner message: fails before dispatch without silently truncating.
    const hugeLatest = [...history, makeChatMessage({ id: "huge", content: "中文🚀".repeat(2000) })];
    expect(() =>
      allocateChatContext({
        maxContextTokens: 1000,
        system,
        history: hugeLatest,
        cursor: { createdAt: null, messageId: null, offset: null },
        tools,
      }),
    ).toThrow(/context limit/);
  });

  it("handles summarization unavailable due to quota, summary growth, and large retry receipts cleanly", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 1100, maxAiRequestsPerDay: 1 } });
      const conv = s.conversations.create("Quota & receipts");
      for (let i = 0; i < 12; i++) {
        s.conversations.addMessage({
          conversation_id: conv.id,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Message ${i}: ${"hello ".repeat(20)}`,
        });
      }

      let summaryCalls = 0;
      let chatCalls = 0;
      const provider = new MockAIProvider(0);
      provider.generate = async () => {
        summaryCalls++;
        return { text: "Should not run", usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 1 }, outputTokens: { reported: 0, estimated: 1 }, cachedInputTokens: 0 } };
      };
      provider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        chatCalls++;
        const serialized = req.tools.map(serializeProviderTool);
        expect(estimateProviderInputTokens(req.system, req.messages, serialized)).toBeLessThanOrEqual(1100);
        yield { type: "text", delta: "Completed without summary" };
      };

      const events = await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "Quick check" });
      expect(events.at(-1)).toMatchObject({ type: "done", message: { status: "complete" } });
      expect(summaryCalls).toBe(0);
      expect(chatCalls).toBe(1);

      // Now allow summarization, return a large summary that grows the system prompt, and verify no loop & input stays <= limit.
      s.settings.update({ limits: { maxContextTokens: 1100, maxAiRequestsPerDay: 20 } });
      let bigSummaryCalls = 0;
      provider.generate = async () => {
        bigSummaryCalls++;
        return {
          text: "Important fact. ".repeat(120),
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 50 }, outputTokens: { reported: 0, estimated: 100 }, cachedInputTokens: 0 },
        };
      };
      const growthEvents = await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "Next question" });
      expect(growthEvents.at(-1)).toMatchObject({ type: "done", message: { status: "complete" } });
      expect(bigSummaryCalls).toBe(1);

      // Large retry execution receipts stay bounded within small maxContextTokens.
      const userMsg = s.conversations.addMessage({ conversation_id: conv.id, role: "user", content: "retry with large receipt" });
      s.conversations.addMessage({ conversation_id: conv.id, role: "assistant", content: "", status: "error", error: "Failed" });
      const journal = new ToolJournal(s.db, userMsg.id);
      journal.claim("sig-large", "create_note", "Saving huge note");
      journal.complete("sig-large", { output: { content: "x".repeat(8000) } });
      const retryEvents = await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, retry: true });
      expect(retryEvents.at(-1)).toMatchObject({ type: "done", message: { status: "complete" } });
    });
  });

  it("preserves complete tool call/result pairs on subsequent model steps and enforces binding limit", async () => {
    const system = "You are Talorys.";
    const serializedTools = [
      serializeProviderTool({
        name: "search",
        description: "Search " + "x".repeat(400),
        inputSchema: z.object({ q: z.string() }),
        execute: async () => ({}),
      }),
    ];
    const messages = [
      { role: "user" as const, content: "Old turn 1 " + "a".repeat(300) },
      { role: "assistant" as const, content: "Old reply 1 " + "b".repeat(300) },
      { role: "user" as const, content: "Current question" },
      { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "search", input: { q: "x" } }] },
      { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "c1", toolName: "search", output: { type: "text" as const, value: "r".repeat(600) } }] },
    ];

    // Step budget drops old exchange and drops tool schemas so current user + tool pair fit for final answer.
    const prepared = prepareStepBudget(system, messages, serializedTools, 320, false);
    expect(prepared.toolChoice).toBe("none");
    expect(prepared.activeTools).toEqual([]);
    expect(prepared.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(prepared.messages[0]?.content).toBe("Current question");
    expect(estimateContextTokens(JSON.stringify({ messages: [{ role: "system", content: system }, ...prepared.messages] }))).toBeLessThanOrEqual(320);

    // If tool result alone exceeds maxContextTokens, meteredBinding rejects before dispatch.
    let called = 0;
    const binding = { run: async () => { called++; return {}; } } as unknown as Ai;
    const metered = meteredBinding(binding, [], 150);
    await expect(
      metered.run("@cf/zai-org/glm-4.7-flash", { messages: [{ role: "system", content: system }, ...prepared.messages] } as never),
    ).rejects.toThrow(/context limit/);
    expect(called).toBe(0);
  });
});

describe("4. resumable summary cursor", () => {
  it("processes a long historical message incrementally across multiple calls without skipping content at the end", () => {
    const tailSecret = "CRITICAL_TAIL_FACT_9981";
    const longText = `${"Segment A details. ".repeat(120)}${"Segment B details. ".repeat(120)}${tailSecret}`;
    const messages: ChatMessage[] = [
      makeChatMessage({ id: "m0", content: longText, created_at: "2026-01-01T00:00:00.000Z" }),
      makeChatMessage({ id: "m1", content: "Latest message", created_at: "2026-01-01T00:01:00.000Z" }),
    ];

    let cursor: { createdAt: string | null; messageId: string | null; offset: number | null } = {
      createdAt: null,
      messageId: null,
      offset: null,
    };
    const submittedChunks: string[] = [];
    for (let step = 0; step < 10; step++) {
      const win = buildContextWindow(messages, 60, cursor.createdAt, cursor.messageId, cursor.offset);
      if (win.overflow.length === 0) break;
      const req = summarizationPrompt("Running summary", win.overflow, 450, win.overflowStartOffset);
      expect(req.upto?.id).toBe("m0");
      expect(estimateContextTokens(JSON.stringify(req.messages[0]))).toBeLessThanOrEqual(450);
      submittedChunks.push(req.messages[0]!.content);

      // Cursor must advance strictly monotonically.
      if (req.uptoOffset !== null) {
        expect(req.uptoOffset).toBeGreaterThan(cursor.offset ?? 0);
        expect(req.uptoOffset).toBeLessThan(longText.length);
      }
      cursor = { createdAt: req.upto!.created_at, messageId: req.upto!.id, offset: req.uptoOffset };
      if (cursor.offset === null) break;
    }

    expect(submittedChunks.length).toBeGreaterThan(1);
    expect(cursor.messageId).toBe("m0");
    expect(cursor.offset).toBeNull();
    expect(submittedChunks.at(-1)).toContain(tailSecret);
    // Once completed, m0 is no longer in overflow.
    const doneWin = buildContextWindow(messages, 60, cursor.createdAt, cursor.messageId, cursor.offset);
    expect(doneWin.overflow).toHaveLength(0);
  });

  it("handles equal timestamps, mixed imported/live messages, Unicode surrogate boundaries, and legacy null offsets", () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const emojiText = "🚀中文测试".repeat(300) + "END_EMOJI_MARKER";
    const messages: ChatMessage[] = [
      makeChatMessage({ id: "a", source: "import", role: "user", content: emojiText, created_at: ts }),
      makeChatMessage({ id: "b", source: "chat", role: "assistant", content: "Live reply with same timestamp", created_at: ts }),
      makeChatMessage({ id: "c", source: "chat", role: "user", content: "Latest owner message", created_at: ts }),
    ];

    // Step 1: partial imported message with emoji near boundary.
    const req1 = summarizationPrompt(null, messages.slice(0, 2), 350, 0);
    expect(req1.upto?.id).toBe("a");
    expect(req1.uptoOffset).not.toBeNull();
    expect(req1.messages[0]!.content).toContain("Imported Owner:");
    // No lone UTF-16 surrogates in chunk 1.
    expect(hasLoneSurrogate(req1.messages[0]!.content)).toBe(false);

    // Step 2: resume from offset, verifying imported provenance is preserved on continuation.
    const win2 = buildContextWindow(messages, 40, req1.upto!.created_at, req1.upto!.id, req1.uptoOffset);
    expect(win2.overflow[0]?.id).toBe("a");
    expect(win2.overflowStartOffset).toBe(req1.uptoOffset);
    const req2 = summarizationPrompt("part 1", win2.overflow, 5000, win2.overflowStartOffset);
    expect(req2.messages[0]!.content).toContain("Imported Owner (continued):");
    expect(req2.messages[0]!.content).toContain("END_EMOJI_MARKER");
    expect(req2.messages[0]!.content).toContain("Assistant: Live reply with same timestamp");
    expect(hasLoneSurrogate(req2.messages[0]!.content)).toBe(false);
    expect(req2.upto?.id).toBe("b");
    expect(req2.uptoOffset).toBeNull();

    // Existing summaries created before summary_upto_offset (null/undefined) remain compatible.
    const legacyMessages: ChatMessage[] = [
      makeChatMessage({ id: "a", source: "import", role: "user", content: emojiText, created_at: ts }),
      makeChatMessage({ id: "b", source: "chat", role: "user", content: "Live turn with same timestamp", created_at: ts }),
      makeChatMessage({ id: "c", source: "chat", role: "assistant", content: "Live reply with same timestamp", created_at: ts }),
      makeChatMessage({ id: "d", source: "chat", role: "user", content: "Latest owner message", created_at: ts }),
    ];
    const legacyWin = buildContextWindow(legacyMessages, 5000, ts, "a", null);
    expect(legacyWin.messages.map((m) => m.content)).toEqual([
      "Live turn with same timestamp",
      "Live reply with same timestamp",
      "Latest owner message",
    ]);
  });

  it("does not advance cursor on failed, cancelled, or empty summarization and resumes across DB restart", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 1200, maxAiRequestsPerDay: 50 } });
      const conv = s.conversations.create("Resumable DB cursor");

      const longTail = "TAIL_AFTER_RESTART_42";
      s.conversations.addMessage({
        conversation_id: conv.id,
        role: "user",
        content: `${"Long narrative chunk ".repeat(220)}${longTail}`,
      });
      for (let i = 0; i < SUMMARIZE_THRESHOLD + 2; i++) {
        s.conversations.addMessage({
          conversation_id: conv.id,
          role: i % 2 === 0 ? "assistant" : "user",
          content: `Short follow-up ${i}`,
        });
      }

      // 1. Seed a useful prior summary; empty output must NOT overwrite it or advance cursor.
      const msgs = s.conversations.messages(conv.id);
      s.conversations.setSummary(conv.id, "Useful prior summary", msgs[0]!.created_at, msgs[0]!.id, 100);
      const emptyProvider = new MockAIProvider(0);
      emptyProvider.generate = async () => ({
        text: "   ",
        usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 10 }, outputTokens: { reported: 0, estimated: 0 }, cachedInputTokens: 0 },
      });
      emptyProvider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };
      await runTurn(new AgentRunner(s, emptyProvider), { conversationId: conv.id, message: "turn 1" });
      expect(s.conversations.get(conv.id)).toMatchObject({
        summary: "Useful prior summary",
        summary_upto_id: msgs[0]!.id,
        summary_upto_offset: 100,
      });

      // 2. Failed summarization must NOT advance cursor.
      const failSummaryProvider = new MockAIProvider(0);
      failSummaryProvider.generate = async () => {
        throw new Error("Summary upstream error");
      };
      failSummaryProvider.generateWithTools = emptyProvider.generateWithTools;
      await runTurn(new AgentRunner(s, failSummaryProvider), { conversationId: conv.id, message: "turn 2" });
      expect(s.conversations.get(conv.id)).toMatchObject({
        summary: "Useful prior summary",
        summary_upto_id: msgs[0]!.id,
        summary_upto_offset: 100,
      });

      // 3. Cancelled summarization must NOT advance cursor.
      const abortController = new AbortController();
      const cancelSummaryProvider = new MockAIProvider(0);
      cancelSummaryProvider.generate = async () => {
        abortController.abort();
        throw new DOMException("aborted", "AbortError");
      };
      const cancelledEvents = await runTurn(new AgentRunner(s, cancelSummaryProvider), {
        conversationId: conv.id,
        message: "turn 3",
        signal: abortController.signal,
      });
      expect(cancelledEvents.at(-1)).toMatchObject({ type: "done", message: { status: "cancelled" } });
      expect(s.conversations.get(conv.id)).toMatchObject({
        summary: "Useful prior summary",
        summary_upto_id: msgs[0]!.id,
        summary_upto_offset: 100,
      });

      // 4. Successful summarization advances offset atomically, then resumes cleanly on a fresh runner.
      const seenPrompts: string[] = [];
      const goodProvider = new MockAIProvider(0);
      goodProvider.generate = async (req) => {
        seenPrompts.push(req.messages[0]!.content);
        return {
          text: `Summary step ${seenPrompts.length}`,
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 50 }, outputTokens: { reported: 0, estimated: 10 }, cachedInputTokens: 0 },
        };
      };
      goodProvider.generateWithTools = emptyProvider.generateWithTools;

      await runTurn(new AgentRunner(s, goodProvider), { conversationId: conv.id, message: "turn 4" });
      const afterFirst = s.conversations.get(conv.id)!;
      expect(afterFirst.summary).toBe("Summary step 1");
      // Fresh runner instance reading persisted DB state (simulates DO restart between calls):
      await runTurn(new AgentRunner(s, goodProvider), { conversationId: conv.id, message: "turn 5" });
      expect(seenPrompts.join("\n")).toContain(longTail);
    });
  });
});

describe("6. adjacent invariants and migration 19", () => {
  it("settles in-flight async tools before finalizing so receipts are not lost", async () => {
    await inAgent(async (agent) => {
      const s = agent.services;
      const conv = s.conversations.create("Async settle");
      let finishTool!: () => void;
      const gate = new Promise<void>((resolve) => {
        finishTool = resolve;
      });
      const asyncWrite: ToolDefinition = {
        name: "async_write_test",
        description: "Async write",
        permission: "write",
        input: z.object({ label: z.string() }),
        label: () => "Async write",
        execute: async (input) => {
          await gate;
          return { saved: (input as { label: string }).label };
        },
      };

      const provider = new MockAIProvider(0);
      provider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "async_write_test")!;
        yield { type: "tool-start", id: "a1", name: "async_write_test", input: { label: "v1" } };
        // Start async tool without awaiting before yielding final text (simulates out-of-order provider completion).
        void tool.execute({ label: "v1" }, "a1");
        yield { type: "text", delta: "Started" };
        // Release tool asynchronously right after stream ends.
        queueMicrotask(() => finishTool());
      };

      const runner = new AgentRunner(s, provider, {
        tools: [...ALL_TOOLS, asyncWrite],
        selectMemories: async () => [],
      });
      const events = await runTurn(runner, { conversationId: conv.id, message: "run async" });
      const done = events.at(-1) as { type: "done"; message: ChatMessage };
      expect(done.message.status).toBe("complete");
      expect(done.message.tools[0]?.status).toBe("success");
    });
  });

  it("upgrades a v18 database to v19, conservatively invalidating legacy pending MCP approvals while preserving user data", async () => {
    await freshDo(async (agent, state) => {
      const db = new Database(state.storage);
      const s = agent.services;
      const conv = s.conversations.create("Pre-v19");
      const task = s.tasks.create({ title: "Keep task" });
      const mem = s.memories.create({ content: "Keep memory", category: "fact", source: "manual" });
      const localApproval = s.pendingActions.create({
        conversation_id: conv.id,
        tool: "delete_task",
        target_id: task.id,
        target_version: "local-v1",
        summary: "Delete task",
        payload: null,
      });
      const mcpPending = s.pendingActions.create({
        conversation_id: conv.id,
        tool: "mcp_docs_create_issue",
        target_id: "srv1/create_issue",
        target_version: "legacy-hash-without-auth-gen",
        summary: "Create issue on Docs",
        payload: JSON.stringify({ title: "Bug" }),
      });
      const mcpApproved = s.pendingActions.create({
        conversation_id: conv.id,
        tool: "mcp_docs_create_issue",
        target_id: "srv1/create_issue",
        target_version: "legacy-hash",
        summary: "Already approved",
        payload: JSON.stringify({ title: "Old" }),
      });
      s.pendingActions.claim(mcpApproved.id);
      s.pendingActions.markApproved(mcpApproved.id, "ok");

      s.conversations.addMessage({
        conversation_id: conv.id,
        role: "assistant",
        content: "Proposed",
        tools: [{ id: "c1", name: "mcp_docs_create_issue", label: "Create issue", status: "success", approval: mcpPending }],
      });

      // Simulate v18 schema before migration 19.
      db.run(`DROP TABLE IF EXISTS tal_chat_turn_uncertainty`);
      db.run(`UPDATE tal_schema SET version = 18 WHERE id = 1`);
      expect(schemaVersion(db)).toBe(18);

      // Run migration 19 (and verify idempotency).
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBe(MIGRATIONS.at(-1)!.version);

      // Legacy pending MCP approval is conservatively invalidated.
      expect(s.pendingActions.view(mcpPending.id)).toMatchObject({
        status: "failed",
        error: expect.stringContaining("authorization identity binding"),
      });
      // Message copy was also synced.
      const msg = s.conversations.messages(conv.id)[0]!;
      expect(msg.tools[0]?.approval?.status).toBe("failed");
      // Already-approved MCP action, local pending approval, task, and memory are preserved intact.
      expect(s.pendingActions.view(mcpApproved.id)?.status).toBe("approved");
      expect(s.pendingActions.view(localApproval.id)?.status).toBe("pending");
      expect(s.tasks.get(task.id)?.title).toBe("Keep task");
      expect(s.memories.get(mem.id)?.content).toBe("Keep memory");
    });
  });
});
