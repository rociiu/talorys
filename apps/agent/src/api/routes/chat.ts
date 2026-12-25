import { type ChatStreamEvent, chatRequestSchema, conversationCreateSchema, conversationUpdateSchema, taskPlanSubmitSchema } from "@talorys/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app";
import { body, query } from "../middleware";
import { AppError, NotFoundError, ValidationError } from "../errors";
import { ALL_TOOLS, runApprovedAction } from "../../tools";
import { webSearchTools } from "../../tools/web";

export const chatRoutes = new Hono<AppEnv>();

chatRoutes.get("/conversations", (c) => {
  const { q } = query(c, z.object({ q: z.string().max(200).optional() }));
  return c.json({ conversations: c.env.agent.services.conversations.list({ q }) });
});

chatRoutes.post("/conversations", async (c) => {
  const { title } = await body(c, conversationCreateSchema);
  return c.json({ conversation: c.env.agent.services.conversations.create(title || "New conversation") }, 201);
});

chatRoutes.get("/conversations/:id", (c) => {
  const s = c.env.agent.services;
  const conversation = s.conversations.require(c.req.param("id"));
  const {
    summary: _s,
    summary_upto: _u,
    summary_upto_id: _i,
    summary_upto_offset: _o,
    doc_protected_at: _pa,
    doc_protected_reason: _pr,
    ...rest
  } = conversation;
  const rawMessages = s.taskPlans.withCurrentState(s.pendingActions.withCurrentStatus(s.conversations.messages(conversation.id)));
  const msgIds = rawMessages.map((m) => m.id);
  const attachmentsByMsg = s.files.links.listForMessages(msgIds);
  const citationsByMsg = s.files.links.listCitationsForMessages(msgIds);
  const messages = rawMessages.map((m) => {
    const attachments = attachmentsByMsg.get(m.id);
    const citations = citationsByMsg.get(m.id);
    return {
      ...m,
      ...(attachments?.length ? { attachments } : {}),
      ...(citations?.length ? { citations } : {}),
    };
  });
  return c.json({
    conversation: rest,
    messages,
    streaming: c.env.agent.activeRuns.has(conversation.id),
  });
});

chatRoutes.patch("/conversations/:id", async (c) => {
  const { title } = await body(c, conversationUpdateSchema);
  const {
    summary: _s,
    summary_upto: _u,
    summary_upto_id: _i,
    summary_upto_offset: _o,
    doc_protected_at: _pa,
    doc_protected_reason: _pr,
    ...rest
  } = c.env.agent.services.conversations.rename(c.req.param("id"), title);
  return c.json({ conversation: rest });
});

chatRoutes.delete("/conversations/:id", (c) => {
  const id = c.req.param("id");
  c.env.agent.activeRuns.get(id)?.abort();
  c.env.agent.services.conversations.delete(id);
  return c.json({ deleted: true });
});

chatRoutes.delete("/conversations", async (c) => {
  await body(c, z.object({ confirm: z.literal("DELETE") }));
  for (const controller of c.env.agent.activeRuns.values()) controller.abort();
  const deleted = c.env.agent.services.conversations.deleteAll();
  c.env.agent.services.activity.record("privacy.history_cleared", `Deleted ${deleted} conversation(s)`);
  return c.json({ deleted });
});

/**
 * Streams one agent turn as Server-Sent Events. The stream is produced inside the
 * Durable Object and passes unbuffered through the Worker and the Pages Function.
 */
chatRoutes.post("/chat", async (c) => {
  const input = await body(c, chatRequestSchema, 64 * 1024);
  const agent = c.env.agent;
  if (input.retry && (input.attachments?.length || input.project_id)) {
    throw new ValidationError("Retrying a message cannot expand or change attached files or project scope.");
  }
  if ((input.attachments?.length || input.project_id) && (c.get("remote") || !c.get("sessionId"))) {
    throw new AppError("FORBIDDEN", "File attachments require an owner session.");
  }
  if (input.conversation_id && agent.activeRuns.has(input.conversation_id)) {
    throw new AppError("CONFLICT", "A response is already being generated in this conversation.");
  }
  // Validate attachments and project scope before starting the SSE stream so invalid requests fail with clean HTTP errors.
  if (!input.retry && (input.attachments?.length || input.project_id)) {
    const cap = agent.services.files.capability();
    if (!cap.configured) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (!cap.enabled) {
      throw new AppError("FORBIDDEN", "Files is disabled in Settings.", undefined, undefined, "FILES_DISABLED");
    }
    for (const att of input.attachments ?? []) {
      agent.services.files.links.validateAttachable(att.file_id, att.version_id);
    }
  }
  if (input.project_id && !agent.services.projects.get(input.project_id)) {
    throw new NotFoundError("Project not found.");
  }
  const controller = new AbortController();
  // Claim the conversation now, before any await, so a concurrent request sees the conflict.
  if (input.conversation_id) agent.activeRuns.set(input.conversation_id, controller);
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let clientGone = false;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
  void writer.closed.catch(() => {
    clientGone = true;
    controller.abort();
  });

  const send = async (event: ChatStreamEvent) => {
    if (clientGone) return;
    try {
      await writer.write(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    } catch {
      // The browser disconnected: stop generating to save AI usage.
      clientGone = true;
      controller.abort();
    }
  };

  const run = async () => {
    let conversationId: string | undefined = input.conversation_id;
    try {
      await writer.write(encoder.encode(`: stream open\n\n`));
      for await (const event of agent.runner().chat({
        conversationId: input.conversation_id,
        message: input.message,
        retry: input.retry,
        attachments: input.attachments,
        projectId: input.project_id,
        signal,
      })) {
        if (event.type === "start" || event.type === "title") {
          conversationId = event.conversation_id;
          agent.activeRuns.set(conversationId, controller);
        }
        await send(event);
      }
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError("INTERNAL_ERROR", "Something went wrong.");
      if (!(error instanceof AppError)) console.error("Chat turn failed", error);
      await send({ type: "error", code: appError.code, message: appError.message });
    } finally {
      if (conversationId && agent.activeRuns.get(conversationId) === controller) agent.activeRuns.delete(conversationId);
      try {
        await writer.close();
      } catch {
        /* already closed */
      }
    }
  };
  // Finish durable bookkeeping even when the browser closes the stream.
  agent.keepChatAlive(run());

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
});

chatRoutes.post("/chat/cancel", async (c) => {
  const { conversation_id } = await body(c, z.object({ conversation_id: z.string().min(1).max(64) }));
  const controller = c.env.agent.activeRuns.get(conversation_id);
  controller?.abort();
  return c.json({ cancelled: !!controller });
});

/** Owner approval of a destructive action the agent proposed. The agent has no way to call this. */
chatRoutes.post("/actions/:id/approve", async (c) => {
  const s = c.env.agent.services;
  // Web search and MCP tools that ask first are rebuilt from their current state; a disabled one can't be approved.
  const tools = [...ALL_TOOLS, ...webSearchTools(s.webSearch), ...s.mcp.chatTools()];
  const action = await runApprovedAction(tools, { services: s, timezone: s.settings.get().timezone, mode: "chat" }, c.req.param("id"));
  return c.json({ action });
});

chatRoutes.post("/actions/:id/cancel", (c) => {
  const pending = c.env.agent.services.pendingActions;
  const id = c.req.param("id");
  if (!pending.get(id)) throw new NotFoundError("This action no longer exists.");
  pending.resolve(id, "cancelled");
  return c.json({ action: pending.view(id) });
});

/**
 * Task plans the agent proposed. Only these owner-facing routes can turn a plan into tasks;
 * every call names the conversation the plan was proposed in.
 */
chatRoutes.get("/conversations/:cid/task-plans/:id", (c) => {
  return c.json({ plan: c.env.agent.services.taskPlans.require(c.req.param("cid"), c.req.param("id")) });
});

chatRoutes.patch("/conversations/:cid/task-plans/:id", async (c) => {
  const { revision, plan } = await body(c, taskPlanSubmitSchema, 64 * 1024);
  return c.json({ plan: c.env.agent.services.taskPlans.update(c.req.param("cid"), c.req.param("id"), revision, plan) });
});

chatRoutes.post("/conversations/:cid/task-plans/:id/confirm", async (c) => {
  const { revision, plan } = await body(c, taskPlanSubmitSchema, 64 * 1024);
  const s = c.env.agent.services;
  const result = s.taskPlans.confirm(c.req.param("cid"), c.req.param("id"), revision, plan, s.settings.get().timezone);
  return c.json({ plan: result.draft, replayed: result.replayed });
});

chatRoutes.post("/conversations/:cid/task-plans/:id/cancel", (c) => {
  return c.json({ plan: c.env.agent.services.taskPlans.cancel(c.req.param("cid"), c.req.param("id")) });
});
