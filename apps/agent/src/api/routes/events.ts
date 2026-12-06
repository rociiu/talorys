import {
  EVENT_LIMITS,
  type EventDetail,
  EVENT_STATUSES,
  eventListQuerySchema,
  eventRuleCreateSchema,
  eventRulePreviewSchema,
  eventRuleUpdateSchema,
  eventSourceCreateSchema,
  eventSourceRotateSchema,
  eventSourceUpdateSchema,
} from "@talorys/shared";
import { Hono } from "hono";
import { z } from "zod";
import { BUILTIN_RULE_TEMPLATES } from "../../events/adapters/github";
import { previewRule } from "../../events/rules";
import { canManuallyRetryEvent } from "../../events/state";
import type { AppEnv } from "../app";
import { AppError, ValidationError } from "../errors";
import { body, clientId, query } from "../middleware";

/**
 * External webhook ingestion endpoint. Mounted BEFORE browser session/CSRF/remote-PAT
 * middleware because external webhook clients authenticate strictly via source-scoped
 * bearer tokens (`tev_...`) or GitHub HMAC-SHA256 signatures.
 */
export const eventIngestRoutes = new Hono<AppEnv>();

eventIngestRoutes.post("/events/ingest/:sourceId", async (c) => {
  const sourceId = c.req.param("sourceId");
  const result = await c.env.agent.services.eventIngestion.ingestWebhook(sourceId, c.req.raw, clientId(c));
  const status = result.duplicate || result.ping ? 200 : 202;
  return c.json(result, status);
});

/**
 * Owner-only event management endpoints (sources, rules, activity history, approvals).
 * Protected by session cookie + CSRF; excluded from personal access token allowlist.
 */
export const eventRoutes = new Hono<AppEnv>();

// ---------- Overview & Templates ----------

eventRoutes.get("/events/stats", (c) => c.json(c.env.agent.services.eventIngestion.stats()));

eventRoutes.get("/events/templates", (c) => c.json({ templates: BUILTIN_RULE_TEMPLATES }));

eventRoutes.post("/events/process", async (c) => {
  const result = await c.env.agent.services.eventDispatcher.processBatch();
  c.env.agent.refreshUnread();
  return c.json({ result });
});

// ---------- Event Sources ----------

eventRoutes.get("/events/sources", (c) => {
  const s = c.env.agent.services;
  return c.json({
    sources: s.eventIngestion.listSources(),
    max_sources: EVENT_LIMITS.maxSources,
    github_credentials_available: s.eventCredentials.available,
  });
});

eventRoutes.post("/events/sources", async (c) => {
  const input = await body(c, eventSourceCreateSchema);
  const { source, credential } = await c.env.agent.services.eventIngestion.createSource(input);
  return c.json({ source, credential }, 201);
});

eventRoutes.patch("/events/sources/:id", async (c) => {
  const patch = await body(c, eventSourceUpdateSchema);
  const source = c.env.agent.services.eventIngestion.updateSource(c.req.param("id"), patch);
  return c.json({ source });
});

eventRoutes.post("/events/sources/:id/rotate", async (c) => {
  const input = await body(c, eventSourceRotateSchema);
  const { source, credential } = await c.env.agent.services.eventIngestion.rotateCredential(c.req.param("id"), input);
  return c.json({ source, credential });
});

eventRoutes.post("/events/sources/:id/verify", async (c) => {
  const result = await c.env.agent.services.eventIngestion.verifySourceConnection(c.req.param("id"));
  return c.json(result);
});

eventRoutes.post("/events/sources/:id/test", async (c) => {
  const opts = await body(c, z.object({ process_now: z.boolean().optional().default(true) }).optional().default({ process_now: true }));
  const { event } = await c.env.agent.services.eventIngestion.sendTestEvent(c.req.param("id"));
  if (opts.process_now) {
    await c.env.agent.services.eventDispatcher.processBatch();
    c.env.agent.refreshUnread();
  }
  return c.json({ event: c.env.agent.services.eventsRepo.require(event.id) }, 202);
});

eventRoutes.delete("/events/sources/:id", (c) => {
  const result = c.env.agent.services.eventIngestion.deleteSource(c.req.param("id"));
  return c.json({ deleted: true, ...result });
});

// ---------- Event Rules ----------

eventRoutes.get("/events/rules", (c) => {
  const s = c.env.agent.services;
  return c.json({
    rules: s.eventRulesRepo.list(),
    max_rules: EVENT_LIMITS.maxRules,
  });
});

eventRoutes.post("/events/rules/preview", async (c) => {
  const input = await body(c, eventRulePreviewSchema, 64 * 1024);
  const s = c.env.agent.services;
  const tz = s.settings.get().timezone;
  const result = previewRule(
    input.rule,
    {
      id: "preview-event",
      source_id: input.event.source_id,
      source_name: input.event.source_name,
      source_type: input.event.source_type,
      event_type: input.event.event_type,
      external_id: input.event.external_id,
      title: input.event.title,
      description: input.event.description,
      occurred_at: input.event.occurred_at ?? null,
      received_at: new Date().toISOString(),
      payload: input.event.payload,
      ai_classification: null,
    },
    tz,
  );
  return c.json({ preview: result });
});

eventRoutes.post("/events/rules", async (c) => {
  const input = await body(c, eventRuleCreateSchema);
  const s = c.env.agent.services;
  if (input.enabled && s.eventRulesRepo.countEnabled() >= EVENT_LIMITS.maxRules) {
    throw new AppError("FORBIDDEN", `You can have at most ${EVENT_LIMITS.maxRules} enabled event rules.`);
  }
  if (input.source_id && !s.eventSourcesRepo.get(input.source_id)) {
    throw new ValidationError("Selected event source does not exist.");
  }
  for (const action of input.actions) {
    if ((action.type === "create_task" || action.type === "create_note") && action.project_id) {
      if (!s.projects.get(action.project_id)) throw new ValidationError("Selected project does not exist.");
    }
  }
  const rule = s.eventRulesRepo.create(input);
  s.activity.record("event_rule.created", `Created event rule “${rule.name}”`);
  return c.json({ rule }, 201);
});

eventRoutes.patch("/events/rules/:id", async (c) => {
  const patch = await body(c, eventRuleUpdateSchema);
  const s = c.env.agent.services;
  const id = c.req.param("id");
  const existing = s.eventRulesRepo.require(id);
  if (patch.enabled === true && !existing.enabled && s.eventRulesRepo.countEnabled() >= EVENT_LIMITS.maxRules) {
    throw new AppError("FORBIDDEN", `You can have at most ${EVENT_LIMITS.maxRules} enabled event rules.`);
  }
  if (patch.source_id && !s.eventSourcesRepo.get(patch.source_id)) {
    throw new ValidationError("Selected event source does not exist.");
  }
  if (patch.actions) {
    for (const action of patch.actions) {
      if ((action.type === "create_task" || action.type === "create_note") && action.project_id) {
        if (!s.projects.get(action.project_id)) throw new ValidationError("Selected project does not exist.");
      }
    }
  }
  const rule = s.db.transaction(() => {
    const updated = s.eventRulesRepo.update(id, patch);
    // Invalidate pending/awaiting approvals whenever a rule is disabled or materially modified.
    if (patch.enabled === false && existing.enabled) {
      const cancelled = s.eventActionRunsRepo.cancelUnfinishedForRule(id, "Originating rule was disabled by owner.");
      s.eventExecutor.reconcileEventStatuses(cancelled.eventIds);
    } else if (updated.version > existing.version) {
      const cancelled = s.eventActionRunsRepo.cancelUnfinishedForRule(id, "Originating rule was modified since this action was planned.", {
        belowVersion: updated.version,
      });
      s.eventExecutor.reconcileEventStatuses(cancelled.eventIds);
    }
    return updated;
  });
  return c.json({ rule });
});

eventRoutes.post("/events/rules/:id/duplicate", (c) => {
  const s = c.env.agent.services;
  const original = s.eventRulesRepo.require(c.req.param("id"));
  const rule = s.eventRulesRepo.create({
    name: `${original.name} (copy)`.slice(0, 120),
    description: original.description,
    enabled: false,
    source_id: original.source_id,
    source_type: original.source_type,
    event_type: original.event_type,
    conditions: original.conditions,
    actions: original.actions,
    ai_classification_enabled: original.ai_classification_enabled,
    priority: original.priority,
  });
  return c.json({ rule }, 201);
});

eventRoutes.delete("/events/rules/:id", (c) => {
  const s = c.env.agent.services;
  const existing = s.eventRulesRepo.require(c.req.param("id"));
  s.db.transaction(() => {
    const cancelled = s.eventActionRunsRepo.cancelUnfinishedForRule(existing.id, "Originating rule was deleted by owner.");
    s.eventExecutor.reconcileEventStatuses(cancelled.eventIds);
    s.eventRulesRepo.delete(existing.id);
  });
  s.activity.record("event_rule.deleted", `Deleted event rule “${existing.name}”`);
  return c.json({ deleted: true });
});

// ---------- Approvals ----------

eventRoutes.get("/events/approvals", (c) => {
  const approvals = c.env.agent.services.eventActionRunsRepo.listPendingApprovals(50);
  return c.json({ approvals });
});

eventRoutes.post("/events/approvals/:runId/approve", async (c) => {
  const run = await c.env.agent.services.eventExecutor.approveRun(c.req.param("runId"));
  c.env.agent.refreshUnread();
  return c.json({ run });
});

eventRoutes.post("/events/approvals/:runId/reject", (c) => {
  const run = c.env.agent.services.eventExecutor.rejectRun(c.req.param("runId"));
  return c.json({ run });
});

// ---------- Event Activity & Details ----------

eventRoutes.get("/events", (c) => {
  const q = query(c, eventListQuerySchema);
  const s = c.env.agent.services;
  const page = s.eventsRepo.list(q);
  return c.json({
    ...page,
    event_types: s.eventsRepo.distinctEventTypes(50),
  });
});

eventRoutes.delete("/events", async (c) => {
  const filter = await body(
    c,
    z
      .object({
        source_id: z.string().max(64).optional(),
        status: z.enum(EVENT_STATUSES).optional(),
        before: z.string().datetime({ offset: true }).optional(),
      })
      .optional()
      .default({}),
  );
  const deleted = c.env.agent.services.eventsRepo.deleteByFilter(filter);
  return c.json({ deleted });
});

eventRoutes.get("/events/:id", (c) => {
  const s = c.env.agent.services;
  const event = s.eventsRepo.require(c.req.param("id"));
  const actionRuns = s.eventActionRunsRepo.listForEvent(event.id);
  const taskIds = [...new Set(actionRuns.filter((r) => r.target_entity_type === "task" && r.target_entity_id).map((r) => r.target_entity_id!))];
  const noteIds = [...new Set(actionRuns.filter((r) => r.target_entity_type === "note" && r.target_entity_id).map((r) => r.target_entity_id!))];
  const memoryIds = [...new Set(actionRuns.filter((r) => r.target_entity_type === "memory" && r.target_entity_id).map((r) => r.target_entity_id!))];

  const detail: EventDetail = {
    event,
    action_runs: actionRuns,
    linked_entities: {
      tasks: taskIds
        .map((id) => s.tasks.get(id))
        .filter((t): t is NonNullable<typeof t> => !!t)
        .map((t) => ({ id: t.id, title: t.title, status: t.status })),
      notes: noteIds
        .map((id) => s.notes.get(id))
        .filter((n): n is NonNullable<typeof n> => !!n)
        .map((n) => ({ id: n.id, title: n.title })),
      memories: memoryIds
        .map((id) => s.memories.get(id))
        .filter((m): m is NonNullable<typeof m> => !!m)
        .map((m) => ({ id: m.id, content: m.content, category: m.category })),
    },
  };
  return c.json(detail);
});

eventRoutes.post("/events/:id/retry", async (c) => {
  const s = c.env.agent.services;
  const existing = s.eventsRepo.require(c.req.param("id"));
  if (existing.is_imported) {
    throw new AppError("FORBIDDEN", "Imported historical events cannot be replayed.");
  }
  if (!canManuallyRetryEvent(existing.status, existing.is_imported)) {
    throw new AppError("CONFLICT", `Only failed, partially failed, or cancelled events can be retried (current status: ${existing.status}).`);
  }
  const source = s.eventSourcesRepo.get(existing.source_id);
  if (!source?.enabled) {
    throw new ValidationError("Cannot retry this event because its source is disabled or deleted.");
  }
  s.eventsRepo.scheduleManualRetry(existing.id);
  await s.eventDispatcher.processBatch();
  c.env.agent.refreshUnread();
  return c.json({ event: s.eventsRepo.require(existing.id) });
});

eventRoutes.delete("/events/:id", (c) => {
  c.env.agent.services.eventsRepo.delete(c.req.param("id"));
  return c.json({ deleted: true });
});
