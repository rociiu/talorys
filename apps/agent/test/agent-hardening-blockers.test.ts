import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ChatMessage } from "@talorys/shared";
import type { TalorysAgent } from "../src/agent/talorys-agent";
import { AgentRunner } from "../src/agent/runner";
import { ToolJournal } from "../src/agent/tool-journal";
import { MockAIProvider } from "../src/ai/mock";
import type { AgentEvent, ToolRequest } from "../src/ai/provider";
import { ALL_TOOLS, runApprovedAction, ToolError, ToolExecutor, type ToolDefinition } from "../src/tools";

const signal = () => new AbortController().signal;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function freshDo<R>(fn: (agent: TalorysAgent, state: DurableObjectState) => R | Promise<R>): Promise<R> {
  const stub = await getAgentByName(
    (env as unknown as { TalorysAgent: DurableObjectNamespace<TalorysAgent> }).TalorysAgent,
    `blockers-${crypto.randomUUID().slice(0, 12)}`,
  );
  return runInDurableObject(stub, async (agent: TalorysAgent, state: DurableObjectState) => fn(agent, state));
}

async function runTurn(
  runner: AgentRunner,
  opts: { conversationId: string; message?: string; retry?: boolean; signal?: AbortSignal },
) {
  const events = [];
  for await (const event of runner.chat({
    conversationId: opts.conversationId,
    message: opts.message ?? "continue",
    retry: opts.retry,
    signal: opts.signal ?? signal(),
  })) {
    events.push(event);
  }
  return events;
}

function insertBulkMessages(
  db: TalorysAgent["services"]["db"],
  conversationId: string,
  count: number,
  make: (index: number) => { id?: string; role?: "user" | "assistant"; content: string; created_at: string; source?: "chat" | "import" },
): string[] {
  const ids: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const m = make(i);
      const id = m.id ?? `msg-${String(i).padStart(4, "0")}`;
      ids.push(id);
      db.run(
        `INSERT INTO tal_messages (id, conversation_id, role, content, tools, status, error, created_at, source)
         VALUES (?, ?, ?, ?, '[]', 'complete', NULL, ?, ?)`,
        id,
        conversationId,
        m.role ?? (i % 2 === 0 ? "user" : "assistant"),
        m.content,
        m.created_at,
        m.source ?? "chat",
      );
    }
  });
  return ids;
}

describe("P2: cursor-backed historical summarization beyond 200-message window", () => {
  it("resumes a partially processed summary cursor outside the latest 200 messages in exact chronological order", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 1200, maxAiRequestsPerDay: 50 } });
      const conv = s.conversations.create("250+ messages");

      const tailMarker = "OLD_MESSAGE_ZERO_TAIL_9876";
      const longM0 = `${"Ancient narrative chunk ".repeat(140)}${tailMarker}`;
      const ids = insertBulkMessages(s.db, conv.id, 260, (i) => ({
        content: i === 0 ? longM0 : `Historical entry #${i} details.`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      }));

      // Place a partial cursor near the start of message 0 (outside the latest 200-message window!).
      s.conversations.setSummary(conv.id, "Initial partial summary", new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(), ids[0]!, 200);

      const submitted: string[] = [];
      const provider = new MockAIProvider(0);
      provider.generate = async (req) => {
        submitted.push(req.messages[0]!.content);
        return {
          text: `Summary step ${submitted.length}`,
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 80 }, outputTokens: { reported: 0, estimated: 20 }, cachedInputTokens: 0 },
        };
      };
      provider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };

      // Run 2 turns (simulating DO restart by instantiating a fresh AgentRunner each time).
      await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "turn A" });
      await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "turn B" });

      expect(submitted.length).toBeGreaterThanOrEqual(2);
      // First call MUST resume message 0 at offset 200 (never skip message 0's remaining tail!).
      expect(submitted[0]).toContain("Owner (continued):");
      expect(submitted.join("\n")).toContain(tailMarker);
      // Historical messages #1, #2, #3 must be processed in chronological order after message 0 finishes.
      const combined = submitted.join("\n");
      const posTail = combined.indexOf(tailMarker);
      const pos1 = combined.indexOf("Historical entry #1 details.");
      const pos2 = combined.indexOf("Historical entry #2 details.");
      expect(posTail).toBeGreaterThan(-1);
      expect(pos1).toBeGreaterThan(posTail);
      expect(pos2).toBeGreaterThan(pos1);
    });
  });

  it("handles 1,050 messages with identical timestamps across bounded batches and recovers after AI quota exhaustion", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      const conv = s.conversations.create("1050 identical-ts messages");
      const sameTs = "2026-01-01T12:00:00.000Z";
      const ids = insertBulkMessages(s.db, conv.id, 1050, (i) => ({
        content: `Batch item ${String(i).padStart(4, "0")}`,
        created_at: sameTs,
        source: i < 5 ? "import" : "chat",
      }));

      // Verify bounded keyset pagination walks strictly chronologically across identical timestamps without loading all 1,050 rows.
      const b1 = s.conversations.unsummarizedBacklog(
        conv.id,
        { createdAt: null, messageId: null, offset: null },
        { beforeMessageId: ids[1049]!, limit: 64 },
      );
      expect(b1.messages).toHaveLength(64);
      expect(b1.hasMore).toBe(true);
      expect(b1.messages[0]?.id).toBe(ids[0]);
      expect(b1.messages[63]?.id).toBe(ids[63]);

      const b2 = s.conversations.unsummarizedBacklog(
        conv.id,
        { createdAt: sameTs, messageId: ids[63]!, offset: null },
        { beforeMessageId: ids[1049]!, limit: 64 },
      );
      expect(b2.messages).toHaveLength(64);
      expect(b2.hasMore).toBe(true);
      expect(b2.messages[0]?.id).toBe(ids[64]);
      expect(b2.messages[63]?.id).toBe(ids[127]);

      // Verify recentContextMessages also preserves identical-timestamp messages when cursor is far earlier.
      const recent = s.conversations.recentContextMessages(
        conv.id,
        { createdAt: sameTs, messageId: ids[10]!, offset: null },
        { limit: 200, alwaysIncludeId: ids[1049]! },
      );
      expect(recent).toHaveLength(201);
      expect(recent[0]?.id).toBe(ids[849]);
      expect(recent.at(-1)?.id).toBe(ids[1049]);

      // Simulate AI quota exhaustion preventing summarization, then quota recovery draining from message 0 (including imported provenance).
      s.settings.update({ limits: { maxContextTokens: 1200, maxAiRequestsPerDay: 1 } });
      const submitted: string[] = [];
      const provider = new MockAIProvider(0);
      provider.generate = async (req) => {
        submitted.push(req.messages[0]!.content);
        return {
          text: `Batch summary ${submitted.length}`,
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 50 }, outputTokens: { reported: 0, estimated: 15 }, cachedInputTokens: 0 },
        };
      };
      provider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };

      await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "under quota" });
      expect(submitted).toHaveLength(0);
      expect(s.conversations.get(conv.id)?.summary_upto_id).toBeNull();

      // Restore quota: summarizer must start at message 0 (preserving Imported provenance), never skipping ahead!
      s.settings.update({ limits: { maxContextTokens: 1200, maxAiRequestsPerDay: 50 } });
      await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "after quota restored" });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("Imported Owner: Batch item 0000");
      expect(submitted[0]).toContain("Batch item 0001");
    });
  });

  it("keeps partial summary offsets stable when approval and task-plan statuses change between partial requests", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 1050, maxAiRequestsPerDay: 50 } });
      const conv = s.conversations.create("Mutable approval/plan notes");
      const task = s.tasks.create({ title: "Target for mutable approval" });

      // Propose both an approval and a task plan attached to a long assistant message.
      const approval = s.pendingActions.create({
        conversation_id: conv.id,
        tool: "delete_task",
        target_id: task.id,
        target_version: "v1",
        summary: "Delete task “Target for mutable approval”",
        payload: null,
      });
      const { draft } = s.taskPlans.propose(conv.id, {
        title: "Launch Plan",
        tasks: [{ title: "Step one" }, { title: "Step two" }],
      });

      const bodyMarkerStart = "START_MARKER_ALPHA";
      const bodyMarkerMiddle = "MIDDLE_MARKER_BETA";
      const bodyMarkerEnd = "END_MARKER_GAMMA";
      const longBody = `${bodyMarkerStart} ${"🚀中文详细说明 ".repeat(180)} ${bodyMarkerMiddle} ${"后续步骤记录 ".repeat(180)} ${bodyMarkerEnd}`;

      const msg = s.conversations.addMessage({
        conversation_id: conv.id,
        role: "assistant",
        content: longBody,
        tools: [
          { id: "c1", name: "delete_task", label: "Delete", status: "success", approval },
          { id: "c2", name: "propose_task_plan", label: "Plan", status: "success", plan: draft },
        ],
      });

      // Add enough follow-up messages so `msg` overflows the active context window.
      for (let i = 0; i < 10; i++) {
        s.conversations.addMessage({
          conversation_id: conv.id,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Follow-up ${i}: ${"recent chat ".repeat(10)}`,
        });
      }

      const chunks: string[] = [];
      const provider = new MockAIProvider(0);
      provider.generate = async (req) => {
        chunks.push(req.messages[0]!.content);
        return {
          text: `Summary chunk ${chunks.length}`,
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 60 }, outputTokens: { reported: 0, estimated: 15 }, cachedInputTokens: 0 },
        };
      };
      provider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };

      // Step 1: First partial summarization of `msg`.
      await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "step 1" });
      const after1 = s.conversations.get(conv.id)!;
      expect(after1.summary_upto_id).toBe(msg.id);
      expect(after1.summary_upto_offset).not.toBeNull();
      const offset1 = after1.summary_upto_offset!;
      expect(chunks[0]).toContain(bodyMarkerStart);

      // Mutate BOTH the approval (pending -> approved) AND task plan (pending -> confirmed) between partial requests!
      s.pendingActions.claim(approval.id);
      s.pendingActions.markApproved(approval.id);
      s.taskPlans.confirm(conv.id, draft.id, draft.revision, draft.plan, "UTC");

      // Continue summarizing until `msg` completes; verify exact continuation from `offset1` with zero drift and updated outcome notes.
      for (let step = 2; step <= 8; step++) {
        const cur = s.conversations.get(conv.id)!;
        if (cur.summary_upto_id === msg.id && cur.summary_upto_offset === null) break;
        if (cur.summary_upto_id !== msg.id) break;
        await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: `step ${step}` });
      }

      // Extract the exact continuation prefix from chunk 2 to prove zero offset drift.
      const expectedContinuationPrefix = longBody.slice(offset1, offset1 + 12);
      expect(chunks[1]).toContain(`Assistant (continued): ${expectedContinuationPrefix}`);

      const allSubmitted = chunks.join("\n");
      expect(allSubmitted).toContain(bodyMarkerMiddle);
      expect(allSubmitted).toContain(bodyMarkerEnd);
      // Finalized chunk includes the CURRENT reconciled approval and task-plan outcomes!
      expect(allSubmitted).toContain("approved by the owner and done");
      expect(allSubmitted).toContain("confirmed by the owner; 2 task(s) were created");
    });
  });

  it("handles legacy timestamp-only cursors and deleted cursor messages conservatively", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      const conv = s.conversations.create("Legacy & deleted cursors");
      const ts1 = "2026-01-01T00:00:00.000Z";
      const ts2 = "2026-01-01T00:01:00.000Z";
      const ids = insertBulkMessages(s.db, conv.id, 6, (i) => ({
        content: `Item ${i}`,
        created_at: i < 3 ? ts1 : ts2,
      }));

      // Legacy timestamp-only cursor (messageId = null): strictly after ts1 -> starts at Item 3.
      const legacy = s.conversations.unsummarizedBacklog(
        conv.id,
        { createdAt: ts1, messageId: null, offset: null },
        { beforeMessageId: ids[5]!, limit: 10 },
      );
      expect(legacy.messages.map((m) => m.id)).toEqual([ids[3], ids[4]]);

      // Deleted cursor message sharing ts1 with siblings: conservatively resumes at >= ts1 (does not skip Item 1 or Item 2).
      s.conversations.deleteMessage(ids[0]!);
      const afterDelete = s.conversations.unsummarizedBacklog(
        conv.id,
        { createdAt: ts1, messageId: ids[0]!, offset: 10 },
        { beforeMessageId: ids[5]!, limit: 10 },
      );
      expect(afterDelete.messages.map((m) => m.id)).toEqual([ids[1], ids[2], ids[3], ids[4]]);
    });
  });

  it("resumes surrogate-pair emoji offsets past SQLite code-point length and keeps cursor intact on failed or cancelled summarization", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      s.settings.update({ limits: { maxContextTokens: 1200, maxAiRequestsPerDay: 50 } });
      const conv = s.conversations.create("Emoji UTF-16 offset & failure safety");

      // 600 astral-plane emoji = 600 SQLite length() code points, but 1,200 UTF-16 JS code units!
      const emojiTail = "EMOJI_END_MARKER_42";
      const emojiBody = `${"🚀".repeat(600)}${emojiTail}`;
      const ids = insertBulkMessages(s.db, conv.id, 220, (i) => ({
        content: i === 0 ? emojiBody : `Message #${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      }));

      // Offset 900 exceeds SQLite length(emojiBody) (~619), yet 300+ UTF-16 units remain in JS!
      const partialOffset = 900;
      const m0Ts = new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString();
      s.conversations.setSummary(conv.id, "Prior emoji summary", m0Ts, ids[0]!, partialOffset);

      // Verify both repository methods treat offset 900 as partial (never skipping the tail!).
      const backlog = s.conversations.unsummarizedBacklog(
        conv.id,
        { createdAt: m0Ts, messageId: ids[0]!, offset: partialOffset },
        { beforeMessageId: ids[219]!, limit: 10 },
      );
      expect(backlog.messages[0]?.id).toBe(ids[0]);
      expect(backlog.startOffset).toBe(partialOffset);

      // 1. Failed summarization must leave summary and cursor untouched.
      const failProvider = new MockAIProvider(0);
      failProvider.generate = async () => {
        throw new Error("Transient summary failure");
      };
      failProvider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };
      await runTurn(new AgentRunner(s, failProvider), { conversationId: conv.id, message: "turn fail summary" });
      expect(s.conversations.get(conv.id)).toMatchObject({
        summary: "Prior emoji summary",
        summary_upto_id: ids[0],
        summary_upto_offset: partialOffset,
      });

      // 2. Cancelled summarization must leave summary and cursor untouched.
      const cancelCtrl = new AbortController();
      const cancelProvider = new MockAIProvider(0);
      cancelProvider.generate = async () => {
        cancelCtrl.abort();
        throw new Error("Aborted");
      };
      await runTurn(new AgentRunner(s, cancelProvider), {
        conversationId: conv.id,
        message: "turn cancel summary",
        signal: cancelCtrl.signal,
      });
      expect(s.conversations.get(conv.id)).toMatchObject({
        summary: "Prior emoji summary",
        summary_upto_id: ids[0],
        summary_upto_offset: partialOffset,
      });

      // 3. Subsequent healthy turn resumes at exact UTF-16 offset 900 and submits the emoji tail!
      const submitted: string[] = [];
      const okProvider = new MockAIProvider(0);
      okProvider.generate = async (req) => {
        submitted.push(req.messages[0]!.content);
        return {
          text: "Completed emoji summary",
          usage: { model: "mock", billable: false, inputTokens: { reported: 0, estimated: 50 }, outputTokens: { reported: 0, estimated: 15 }, cachedInputTokens: 0 },
        };
      };
      okProvider.generateWithTools = async function* (): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "ok" };
      };
      await runTurn(new AgentRunner(s, okProvider), { conversationId: conv.id, message: "turn ok summary" });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContain("Owner (continued):");
      expect(submitted[0]).toContain(emojiTail);
    });
  });
});

describe("P3: bounded tool settlement, executor sealing, and late-outcome reconciliation", () => {
  it("settles an outstanding async write on provider failure and owner cancellation within the settlement window", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;

      // 1. Provider failure while async write is in flight -> settles within bound and records success receipt.
      const convErr = s.conversations.create("Provider fail with async write");
      const gate1 = deferred<void>();
      let runs1 = 0;
      const asyncTool1: ToolDefinition = {
        name: "async_mutation",
        description: "Async mutation",
        permission: "write",
        input: z.object({ tag: z.string() }),
        label: (i) => `Mutate ${(i as { tag: string }).tag}`,
        execute: async (input) => {
          runs1++;
          await gate1.promise;
          return { committed: (input as { tag: string }).tag };
        },
      };
      const failProvider = new MockAIProvider(0);
      failProvider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "async_mutation")!;
        yield { type: "tool-start", id: "call-1", name: "async_mutation", input: { tag: "err-path" } };
        void tool.execute({ tag: "err-path" }, "call-1").catch(() => {});
        queueMicrotask(() => gate1.resolve());
        throw new Error("Provider disconnected mid-turn");
      };
      const errEvents = await runTurn(
        new AgentRunner(s, failProvider, { tools: [...ALL_TOOLS, asyncTool1], selectMemories: async () => [] }, [], { settleTimeoutMs: 500 }),
        { conversationId: convErr.id, message: "run err" },
      );
      const errMsg = (errEvents.at(-1) as { message: ChatMessage }).message;
      expect(errMsg.status).toBe("error");
      expect(errMsg.tools[0]?.status).toBe("success");
      expect(runs1).toBe(1);

      // 2. Owner cancellation while async write is in flight -> reports actual committed outcome while keeping turn cancelled.
      const convCancel = s.conversations.create("Cancel with async write");
      const gate2 = deferred<void>();
      const controller = new AbortController();
      const asyncTool2: ToolDefinition = {
        name: "async_mutation_2",
        description: "Async mutation 2",
        permission: "write",
        input: z.object({ tag: z.string() }),
        label: (i) => `Mutate ${(i as { tag: string }).tag}`,
        execute: async (input) => {
          await gate2.promise;
          return { committed: (input as { tag: string }).tag };
        },
      };
      const cancelProvider = new MockAIProvider(0);
      cancelProvider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "async_mutation_2")!;
        yield { type: "tool-start", id: "call-2", name: "async_mutation_2", input: { tag: "cancel-path" } };
        void tool.execute({ tag: "cancel-path" }, "call-2").catch(() => {});
        controller.abort();
        queueMicrotask(() => gate2.resolve());
      };
      const cancelEvents = await runTurn(
        new AgentRunner(s, cancelProvider, { tools: [...ALL_TOOLS, asyncTool2], selectMemories: async () => [] }, [], { settleTimeoutMs: 500 }),
        { conversationId: convCancel.id, message: "run cancel", signal: controller.signal },
      );
      const cancelMsg = (cancelEvents.at(-1) as { message: ChatMessage }).message;
      expect(cancelMsg.status).toBe("cancelled");
      expect(cancelMsg.tools[0]?.status).toBe("success");
    });
  });

  it("bounds settlement on timeout or indefinitely unresolved tool and reconciles late success/failure safely", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;

      // 1. Late successful mutation after turn finalization reconciles both durable receipt and assistant message.
      const convLateOk = s.conversations.create("Late success");
      const gateOk = deferred<void>();
      let lateExecutions = 0;
      const lateOkTool: ToolDefinition = {
        name: "late_ok_write",
        description: "Late ok write",
        permission: "write",
        input: z.object({ id: z.string() }),
        label: () => "Late ok write",
        execute: async (i) => {
          lateExecutions++;
          await gateOk.promise;
          return { done: (i as { id: string }).id };
        },
      };
      let capturedToolFn!: (input: unknown, callId: string) => Promise<unknown>;
      const providerLateOk = new MockAIProvider(0);
      providerLateOk.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "late_ok_write")!;
        capturedToolFn = tool.execute;
        yield { type: "tool-start", id: "late-1", name: "late_ok_write", input: { id: "x1" } };
        void tool.execute({ id: "x1" }, "late-1").catch(() => {});
        throw new Error("Stream dropped while tool running");
      };

      const eventsOk = await runTurn(
        new AgentRunner(s, providerLateOk, { tools: [...ALL_TOOLS, lateOkTool], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convLateOk.id, message: "start late ok" },
      );
      const persistedOk = (eventsOk.at(-1) as { message: ChatMessage }).message;
      expect(persistedOk.status).toBe("error");
      expect(persistedOk.tools[0]?.status).toBe("error");
      expect(persistedOk.tools[0]?.error).toContain("uncertain");

      // Late provider callback attempting dispatch AFTER executor sealing must be refused!
      await expect(capturedToolFn({ id: "after-seal" }, "late-after-seal")).rejects.toThrow(/already finished/);
      expect(lateExecutions).toBe(1);

      // Now release the in-flight mutation after turn finalization!
      gateOk.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Both assistant message activity AND durable journal receipt are reconciled to success!
      const reconciledMsg = s.conversations.lastMessage(convLateOk.id)!;
      expect(reconciledMsg.id).toBe(persistedOk.id);
      expect(reconciledMsg.tools[0]?.status).toBe("success");
      const userMsgId = s.conversations.messages(convLateOk.id)[0]!.id;
      const receipts = new ToolJournal(s.db, userMsgId).entries();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.outcome).toEqual({ output: { done: "x1" }, planId: undefined });

      // 2. Late failed mutation after turn finalization keeps receipt uncertain and preserves error on message.
      const convLateFail = s.conversations.create("Late failure");
      const gateFail = deferred<void>();
      const lateFailTool: ToolDefinition = {
        name: "late_fail_write",
        description: "Late fail write",
        permission: "write",
        input: z.object({ id: z.string() }),
        label: () => "Late fail write",
        execute: async () => {
          await gateFail.promise;
          throw new Error("Remote boom");
        },
      };
      const providerLateFail = new MockAIProvider(0);
      providerLateFail.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "late_fail_write")!;
        yield { type: "tool-start", id: "lf-1", name: "late_fail_write", input: { id: "f1" } };
        void tool.execute({ id: "f1" }, "lf-1").catch(() => {});
        throw new Error("Stream dropped");
      };
      await runTurn(
        new AgentRunner(s, providerLateFail, { tools: [...ALL_TOOLS, lateFailTool], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convLateFail.id, message: "start late fail" },
      );
      gateFail.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const userFailId = s.conversations.messages(convLateFail.id)[0]!.id;
      expect(new ToolJournal(s.db, userFailId).entries()[0]?.outcome).toBeNull();
      expect(s.conversations.lastMessage(convLateFail.id)?.tools[0]?.status).toBe("error");
      expect(s.conversations.lastMessage(convLateFail.id)?.tools[0]?.error).toContain("uncertain");

      // 3. Timeout & indefinitely unresolved tool do NOT block turn finalization and do NOT clear outstanding receipts.
      const convHung = s.conversations.create("Indefinitely unresolved");
      const neverResolvingTool: ToolDefinition = {
        name: "never_resolves",
        description: "Never resolves",
        permission: "write",
        input: z.object({}),
        label: () => "Hung write",
        execute: () => new Promise(() => {}),
      };
      const timeoutCtrl = new AbortController();
      const providerHung = new MockAIProvider(0);
      providerHung.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const tool = req.tools.find((t) => t.name === "never_resolves")!;
        yield { type: "tool-start", id: "hung-1", name: "never_resolves", input: {} };
        void tool.execute({}, "hung-1").catch(() => {});
        timeoutCtrl.abort(new DOMException("deadline", "TimeoutError"));
      };
      const hungEvents = await runTurn(
        new AgentRunner(s, providerHung, { tools: [...ALL_TOOLS, neverResolvingTool], selectMemories: async () => [] }, [], { settleTimeoutMs: 25 }),
        { conversationId: convHung.id, message: "run hung", signal: timeoutCtrl.signal },
      );
      expect(hungEvents.at(-1)).toMatchObject({
        type: "done",
        message: { status: "error", tools: [{ status: "error", error: expect.stringContaining("uncertain") }] },
      });
      const hungUserId = s.conversations.messages(convHung.id)[0]!.id;
      expect(new ToolJournal(s.db, hungUserId).entries()).toHaveLength(1);
    });
  });

  it("prevents late completions from overwriting newer retries, recreating deleted conversations, or leaving cancelled proposals active", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;

      // 1. Retry while previous mutation remains uncertain: late completion must NOT overwrite the retry's reply.
      const convRetry = s.conversations.create("Retry during uncertain");
      const gateRetry = deferred<void>();
      const slowWrite: ToolDefinition = {
        name: "slow_write",
        description: "Slow write",
        permission: "write",
        input: z.object({ tag: z.string() }),
        label: () => "Slow write",
        execute: async () => {
          await gateRetry.promise;
          return { ok: true };
        },
      };
      const provider1 = new MockAIProvider(0);
      provider1.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        yield { type: "tool-start", id: "sw-1", name: "slow_write", input: { tag: "first" } };
        void req.tools.find((t) => t.name === "slow_write")!.execute({ tag: "first" }, "sw-1").catch(() => {});
        throw new Error("First attempt failed");
      };
      await runTurn(
        new AgentRunner(s, provider1, { tools: [...ALL_TOOLS, slowWrite], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convRetry.id, message: "do slow write" },
      );

      // Retry while slow_write is still uncertain: attempting a new mutation is blocked, retry completes with text.
      const provider2 = new MockAIProvider(0);
      provider2.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        await expect(req.tools.find((t) => t.name === "create_task")!.execute({ title: "Blocked" }, "t-blocked")).rejects.toThrow(
          /cannot safely run a new version/,
        );
        yield { type: "text", delta: "Please check the previous uncertain write." };
      };
      const retryEvents = await runTurn(
        new AgentRunner(s, provider2, { tools: [...ALL_TOOLS, slowWrite], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convRetry.id, retry: true },
      );
      const retryReply = (retryEvents.at(-1) as { message: ChatMessage }).message;
      expect(retryReply.status).toBe("complete");

      // Release slow_write from Attempt 1 AFTER retry replaced Attempt 1's assistant message.
      gateRetry.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const latestAfter = s.conversations.lastMessage(convRetry.id)!;
      expect(latestAfter.id).toBe(retryReply.id);
      expect(latestAfter.content).toBe("Please check the previous uncertain write.");
      expect(latestAfter.tools[0]?.status).toBe("error");

      // 2. Conversation deleted before outstanding tool completes: must NOT recreate conversation or receipts.
      const convDel = s.conversations.create("Delete during in-flight");
      const gateDel = deferred<void>();
      const slowDelWrite: ToolDefinition = {
        name: "slow_del_write",
        description: "Slow del write",
        permission: "write",
        input: z.object({}),
        label: () => "Slow del write",
        execute: async () => {
          await gateDel.promise;
          return { ok: true };
        },
      };
      const providerDel = new MockAIProvider(0);
      providerDel.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        yield { type: "tool-start", id: "sd-1", name: "slow_del_write", input: {} };
        void req.tools.find((t) => t.name === "slow_del_write")!.execute({}, "sd-1").catch(() => {});
        throw new Error("Drop");
      };
      await runTurn(
        new AgentRunner(s, providerDel, { tools: [...ALL_TOOLS, slowDelWrite], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convDel.id, message: "run then delete" },
      );
      const delUserId = s.conversations.messages(convDel.id)[0]!.id;
      s.conversations.delete(convDel.id);

      gateDel.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(s.conversations.get(convDel.id)).toBeNull();
      expect(s.db.all(`SELECT * FROM tal_chat_tool_runs WHERE user_message_id = ?`, delUserId)).toHaveLength(0);

      // 3. Multiple parallel tools with mixed outcomes (one succeeds, one fails, one settles late) + proposal during cancellation.
      const convMixed = s.conversations.create("Parallel mixed");
      const gateLate = deferred<void>();
      const fastOk: ToolDefinition = {
        name: "par_ok",
        description: "ok",
        permission: "write",
        atomic: true,
        input: z.object({}),
        label: () => "Fast ok",
        execute: () => ({ ok: true }),
      };
      const fastFail: ToolDefinition = {
        name: "par_fail",
        description: "fail",
        permission: "write",
        atomic: true,
        input: z.object({}),
        label: () => "Fast fail",
        execute: () => {
          throw new ToolError("Validation failed");
        },
      };
      const latePar: ToolDefinition = {
        name: "par_late",
        description: "late",
        permission: "write",
        input: z.object({}),
        label: () => "Late par",
        execute: async () => {
          await gateLate.promise;
          return { late: true };
        },
      };
      const providerMixed = new MockAIProvider(0);
      providerMixed.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        yield { type: "tool-start", id: "p-ok", name: "par_ok", input: {} };
        const outOk = await req.tools.find((t) => t.name === "par_ok")!.execute({}, "p-ok");
        yield { type: "tool-end", id: "p-ok", name: "par_ok", output: outOk };

        yield { type: "tool-start", id: "p-fail", name: "par_fail", input: {} };
        try {
          await req.tools.find((t) => t.name === "par_fail")!.execute({}, "p-fail");
        } catch (err) {
          yield { type: "tool-end", id: "p-fail", name: "par_fail", output: null, error: (err as Error).message };
        }

        yield { type: "tool-start", id: "p-late", name: "par_late", input: {} };
        void req.tools.find((t) => t.name === "par_late")!.execute({}, "p-late").catch(() => {});
        // Provider finishes with empty text while `par_late` is still in flight.
      };
      const mixedEvents = await runTurn(
        new AgentRunner(s, providerMixed, { tools: [...ALL_TOOLS, fastOk, fastFail, latePar], selectMemories: async () => [] }, [], { settleTimeoutMs: 10 }),
        { conversationId: convMixed.id, message: "run parallel mixed" },
      );
      const mixedMsg = (mixedEvents.at(-1) as { message: ChatMessage }).message;
      expect(mixedMsg.status).toBe("complete");
      // Fallback MUST reflect mixed outcomes (completed + failed + uncertain) rather than "Done."!
      expect(mixedMsg.content).toContain("1 action completed");
      expect(mixedMsg.content).toContain("1 action failed");
      expect(mixedMsg.content).toContain("uncertain outcome");
      // Outstanding receipt must NOT have been cleared while `par_late` was in flight!
      const mixedUserId = s.conversations.messages(convMixed.id)[0]!.id;
      expect(new ToolJournal(s.db, mixedUserId).entries().some((e) => e.activity.name === "par_late" && e.outcome === null)).toBe(true);

      // Once `par_late` completes, its message activity reconciles to success and completed receipts clean up!
      gateLate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const mixedAfter = s.conversations.lastMessage(convMixed.id)!;
      expect(mixedAfter.tools.find((t) => t.name === "par_late")?.status).toBe("success");
      expect(new ToolJournal(s.db, mixedUserId).entries()).toHaveLength(0);

      // 4. Proposal produced during cancellation is withdrawn and cannot be confirmed/approved.
      const convPropCancel = s.conversations.create("Proposal during cancel");
      const cancelCtrl = new AbortController();
      let proposedPlanId = "";
      const providerPropCancel = new MockAIProvider(0);
      providerPropCancel.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        const input = { title: "Cancelled plan", tasks: [{ title: "T1" }, { title: "T2" }] };
        yield { type: "tool-start", id: "pl-1", name: "propose_task_plan", input };
        const out = (await req.tools.find((t) => t.name === "propose_task_plan")!.execute(input, "pl-1")) as { plan_id: string };
        proposedPlanId = out.plan_id;
        cancelCtrl.abort();
      };
      const propEvents = await runTurn(new AgentRunner(s, providerPropCancel), {
        conversationId: convPropCancel.id,
        message: "make plan",
        signal: cancelCtrl.signal,
      });
      expect(propEvents.at(-1)).toMatchObject({ type: "done", message: { status: "cancelled" } });
      const draft = s.taskPlans.get(proposedPlanId)!;
      expect(draft.status).toBe("cancelled");
      expect(() => s.taskPlans.confirm(convPropCancel.id, draft.id, draft.revision, draft.plan, "UTC")).toThrow(/cancelled/i);

      // Verify executor sealing directly on ToolExecutor.
      const directExec = new ToolExecutor(ALL_TOOLS, { services: s, timezone: "UTC", mode: "chat" }, { maxToolCalls: 4 });
      directExec.seal();
      expect(directExec.isSealed).toBe(true);
      await expect(directExec.execute("create_task", { title: "Should never run" })).rejects.toThrow(/already finished/);
      expect(s.tasks.list({ q: "Should never run" })).toHaveLength(0);
    });
  });

  it("prevents a local approval from running when an async tool cancels and never calls runApprovedAction automatically", async () => {
    await freshDo(async (agent) => {
      const s = agent.services;
      const conv = s.conversations.create("Approval cancel check");
      const task = s.tasks.create({ title: "Keep safe" });
      const ctrl = new AbortController();
      const provider = new MockAIProvider(0);
      provider.generateWithTools = async function* (req: ToolRequest): AsyncIterable<AgentEvent> {
        yield { type: "tool-start", id: "d1", name: "delete_task", input: { task: task.id } };
        await req.tools.find((t) => t.name === "delete_task")!.execute({ task: task.id }, "d1");
        ctrl.abort();
      };
      const events = await runTurn(new AgentRunner(s, provider), { conversationId: conv.id, message: "delete", signal: ctrl.signal });
      const approval = (events.at(-1) as { message: ChatMessage }).message.tools[0]!.approval!;
      expect(approval.status).toBe("cancelled");
      await expect(runApprovedAction(ALL_TOOLS, { services: s, timezone: "UTC", mode: "chat" }, approval.id)).rejects.toThrow(/already handled/);
      expect(s.tasks.get(task.id)).not.toBeNull();
    });
  });
});
