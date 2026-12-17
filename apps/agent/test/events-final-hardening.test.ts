import { describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { EVENT_LIMITS } from "@talorys/shared";
import type { TalorysAgent } from "../src/agent/talorys-agent";
import { type AIProvider, estimatedUsage } from "../src/ai/provider";
import type { Database } from "../src/db/database";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate, schemaVersion } from "../src/db/migrations";
import { EventClassifier } from "../src/events/classifier";
import { EventDispatcher, type EventScheduler } from "../src/events/dispatcher";
import { EventIngestionService } from "../src/events/ingestion";
import { buildToday } from "../src/services/today";
import { BASE, freshIp, inAgent, loggedIn } from "./helpers";

async function rawIngest(sourceId: string, body: string, headers: Record<string, string> = {}) {
  return (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`${BASE}/api/events/ingest/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": freshIp(),
        ...headers,
      },
      body,
    }),
  );
}

class FakeScheduler implements EventScheduler {
  seq = 0;
  readonly active = new Map<string, Date>();
  readonly ops: string[] = [];

  async schedule(at: Date): Promise<string> {
    this.ops.push(`schedule:${at.toISOString()}`);
    const id = `sched-${++this.seq}`;
    this.active.set(id, at);
    return id;
  }

  async cancel(scheduleId: string): Promise<void> {
    this.ops.push(`cancel:${scheduleId}`);
    this.active.delete(scheduleId);
  }

  async exists(scheduleId: string): Promise<boolean> {
    return this.active.has(scheduleId);
  }
}

function makeStubAiProvider(generateFn: () => Promise<string>): AIProvider {
  const model = "@cf/meta/llama-3.1-8b-instruct-fast";
  return {
    id: "stub",
    model,
    billable: false,
    async generate(req) {
      const text = await generateFn();
      return { text, usage: estimatedUsage({ model, billable: false }, req.system, text) };
    },
    async *stream() {},
    async *generateWithTools() {},
  };
}

describe("P1 #3 — Source authorization revisions vs credential revisions", () => {
  it("invalidates pending approval when allowed_event_types removes its event type", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string; authorization_revision: number }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "AllowedType Src", source_type: "generic", allowed_event_types: ["alpha.*"] },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Alpha Memory",
        source_id: src.source.id,
        event_type: "alpha.*",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "m1", type: "propose_memory", content: "Alpha {{title}}", category: "fact" }],
      },
    });

    const ing = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "alpha.one", external_id: `at-${crypto.randomUUID()}`, title: "Alpha item", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(ing.status).toBe(202);
    const { event_id } = (await ing.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });

    const detBefore = await owner.json<{ action_runs: Array<{ id: string; status: string }> }>(`/api/events/${event_id}`);
    const runId = detBefore.action_runs[0]!.id;
    expect(detBefore.action_runs[0]!.status).toBe("awaiting_approval");

    // Remove alpha.* from allowed_event_types -> increments authorization_revision & invalidates approval
    const upd = await owner.json<{ source: { authorization_revision: number } }>(`/api/events/sources/${src.source.id}`, {
      method: "PATCH",
      body: { allowed_event_types: ["beta.*"] },
    });
    expect(upd.source.authorization_revision).toBe(src.source.authorization_revision + 1);

    const approveRes = await owner.call(`/api/events/approvals/${runId}/approve`, { method: "POST", body: {} });
    expect(approveRes.status).toBe(409);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });

  it("credential-only rotation and metadata edits preserve authorization_revision and existing approvals while old credentials fail 401", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string; credential_revision: number; authorization_revision: number }; credential: string }>(
      "/api/events/sources",
      {
        method: "POST",
        body: { name: "Meta & Rot Src", source_type: "generic" },
      },
    );
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Meta Approval Rule",
        source_id: src.source.id,
        event_type: "meta.ev",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "m1", type: "propose_memory", content: "Keep {{title}}", category: "fact" }],
      },
    });

    const uniqueTitle = `MetaKeep-${crypto.randomUUID().slice(0, 8)}`;
    const ing = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "meta.ev", external_id: `meta-${crypto.randomUUID()}`, title: uniqueTitle, payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(ing.status).toBe(202);
    const { event_id } = (await ing.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const det = await owner.json<{ action_runs: Array<{ id: string; status: string }> }>(`/api/events/${event_id}`);
    const runId = det.action_runs[0]!.id;
    expect(det.action_runs[0]!.status).toBe("awaiting_approval");

    // 1. Metadata edits (name, description, rate_limit_per_min, retention_days) preserve both revisions
    const metaUpd = await owner.json<{ source: { credential_revision: number; authorization_revision: number } }>(
      `/api/events/sources/${src.source.id}`,
      {
        method: "PATCH",
        body: { name: "Renamed Src", description: "New desc", rate_limit_per_min: 45, retention_days: 14 },
      },
    );
    expect(metaUpd.source.credential_revision).toBe(src.source.credential_revision);
    expect(metaUpd.source.authorization_revision).toBe(src.source.authorization_revision);

    // 2. Credential rotation increments ONLY credential_revision (NOT authorization_revision)
    const rot = await owner.json<{ source: { credential_revision: number; authorization_revision: number }; credential: string }>(
      `/api/events/sources/${src.source.id}/rotate`,
      { method: "POST", body: {} },
    );
    expect(rot.source.credential_revision).toBe(src.source.credential_revision + 1);
    expect(rot.source.authorization_revision).toBe(src.source.authorization_revision);

    // Old credential rejected on new webhook
    const oldWebhook = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "meta.ev", external_id: `old-${crypto.randomUUID()}`, title: "Old cred", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(oldWebhook.status).toBe(401);

    // Previously accepted approval remains valid and approves cleanly!
    const approveRes = await owner.call(`/api/events/approvals/${runId}/approve`, { method: "POST", body: {} });
    expect(approveRes.status).toBe(200);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });

  it("blocks stale AI classification if source is disabled AND re-enabled while inference is in flight", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string } }>("/api/events/sources", {
      method: "POST",
      body: { name: "InFlight AI Race", source_type: "generic", ai_classification_enabled: true },
    });

    await inAgent(async (agent) => {
      const s = agent.services;
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "InFlight AI Race",
        source_type: "generic",
        event_type: "ai.bounce",
        external_id: `bounce-${crypto.randomUUID()}`,
        title: "Disable+Reenable during AI",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });

      const bouncingProvider = makeStubAiProvider(async () => {
        // Source is disabled AND re-enabled before inference finishes!
        // Source looks enabled again, but authorization_revision has advanced by +2.
        s.eventIngestion.updateSource(src.source.id, { enabled: false });
        s.eventIngestion.updateSource(src.source.id, { enabled: true });
        return JSON.stringify({
          category: "work",
          importance: "high",
          summary: "Must NOT resume under restored permissions",
          suggested_action: "create_task",
          confidence: 0.99,
        });
      });

      const disp = new EventDispatcher({
        db: s.db,
        sources: s.eventSourcesRepo,
        events: s.eventsRepo,
        rules: s.eventRulesRepo,
        actionRuns: s.eventActionRunsRepo,
        notifications: s.notifications,
        settings: s.settings,
        activity: s.activity,
        executor: s.eventExecutor,
        classifier: new EventClassifier(s.db, s.settings, s.usage, () => bouncingProvider),
        retention: s.eventRetention,
        scheduler: new FakeScheduler(),
      });

      await disp.processBatch();
      const after = s.eventsRepo.require(event.id);
      expect(after.status).toBe("cancelled");
      expect(after.ai_classification).toBeNull();
      expect(s.eventActionRunsRepo.listForEvent(event.id)).toHaveLength(0);
    });

    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #4 — Failed actions cannot survive source/rule revocation", () => {
  it("cancels failed actions on source disable and prevents manual or automatic retry after source re-enable while preserving completed effects", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "RevokeFailed Src", source_type: "generic" },
    });
    const goodTaskTitle = `SurvivesRevoke-${crypto.randomUUID().slice(0, 8)}`;
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "RevokeFailed Rule",
        source_id: src.source.id,
        event_type: "rev.fail",
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "ok1", type: "create_task", title: goodTaskTitle, description: "", priority: "low", due_preset: "none" },
          { id: "fail2", type: "create_task", title: "{{payload.missing}}", description: "", priority: "low", due_preset: "none" },
        ],
      },
    });

    const ing = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "rev.fail", external_id: `rf-${crypto.randomUUID()}`, title: "Partial fail then disable", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id } = (await ing.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });

    const before = await owner.json<{ event: { status: string }; action_runs: Array<{ action_id: string; status: string }> }>(
      `/api/events/${event_id}`,
    );
    expect(before.event.status).toBe("partially_failed");
    expect(before.action_runs.find((r) => r.action_id === "fail2")?.status).toBe("failed");

    // Disable source -> failed action MUST become cancelled with prior error preserved; succeeded task preserved!
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "PATCH", body: { enabled: false } });
    // Re-enable source -> MUST NOT revive cancelled action!
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "PATCH", body: { enabled: true } });

    const after = await owner.json<{
      event: { status: string };
      action_runs: Array<{ action_id: string; status: string; error: string | null }>;
      linked_entities: { tasks: Array<{ title: string }> };
    }>(`/api/events/${event_id}`);
    expect(after.action_runs.find((r) => r.action_id === "ok1")?.status).toBe("succeeded");
    expect(after.action_runs.find((r) => r.action_id === "fail2")?.status).toBe("cancelled");
    expect(after.action_runs.find((r) => r.action_id === "fail2")?.error).toContain("Revoked");
    expect(after.linked_entities.tasks).toHaveLength(1);

    // Manual retry must be rejected with 409
    expect((await owner.call(`/api/events/${event_id}/retry`, { method: "POST", body: {} })).status).toBe(409);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });

  it("cancels failed actions when rule is disabled and re-enabled, while valid retry succeeds when authorization is unchanged", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "RuleToggle Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string; version: number } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "RuleToggle Rule",
        source_id: src.source.id,
        event_type: "rt.ev",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "a1", type: "create_task", title: "Task {{title}}", description: "", priority: "medium", due_preset: "none" }],
      },
    });

    // 1. Rule disabled then re-enabled after a failed action -> action is cancelled, manual retry returns 409
    const evRevId = await inAgent((agent) => {
      const s = agent.services;
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "RuleToggle Src",
        source_type: "generic",
        event_type: "rt.ev",
        external_id: `rt-rev-${crypto.randomUUID()}`,
        title: "Rule disable/re-enable",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });
      s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: rule.rule.id,
        rule_name: "RuleToggle Rule",
        rule_version: rule.rule.version,
        action_id: "a1",
        action_type: "create_task",
        action_config: { id: "a1", type: "create_task", title: "Task {{title}}", description: "", priority: "medium", due_preset: "none" },
        source_auth_revision: srcRow.authorization_revision,
        status: "failed",
        idempotency_key: `${event.id}:${rule.rule.id}:a1`,
      });
      s.db.run(
        `UPDATE tal_events SET status = 'failed', plan_created_at = ?, last_error = 'Transient failure' WHERE id = ?`,
        new Date().toISOString(),
        event.id,
      );
      return event.id;
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "PATCH", body: { enabled: false } });
    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "PATCH", body: { enabled: true } });
    expect((await owner.call(`/api/events/${evRevId}/retry`, { method: "POST", body: {} })).status).toBe(409);

    // 2. Valid retry when source & rule authorization are unchanged -> succeeds and creates task!
    const currentRule = await inAgent((a) => a.services.eventRulesRepo.require(rule.rule.id));
    const validTitle = `ValidRetry-${crypto.randomUUID().slice(0, 8)}`;
    const evValidId = await inAgent((agent) => {
      const s = agent.services;
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "RuleToggle Src",
        source_type: "generic",
        event_type: "rt.ev",
        external_id: `rt-ok-${crypto.randomUUID()}`,
        title: validTitle,
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });
      s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: currentRule.id,
        rule_name: currentRule.name,
        rule_version: currentRule.version,
        action_id: "a1",
        action_type: "create_task",
        action_config: currentRule.actions[0]!,
        source_auth_revision: srcRow.authorization_revision,
        status: "failed",
        idempotency_key: `${event.id}:${currentRule.id}:a1`,
      });
      s.db.run(
        `UPDATE tal_events SET status = 'failed', plan_created_at = ?, last_error = 'Transient failure' WHERE id = ?`,
        new Date().toISOString(),
        event.id,
      );
      return event.id;
    });

    const retryOk = await owner.call(`/api/events/${evValidId}/retry`, { method: "POST", body: {} });
    expect(retryOk.status).toBe(200);
    const detOk = await owner.json<{ event: { status: string }; linked_entities: { tasks: Array<{ title: string }> } }>(
      `/api/events/${evValidId}`,
    );
    expect(detOk.event.status).toBe("completed");
    expect(detOk.linked_entities.tasks).toHaveLength(1);
    expect(detOk.linked_entities.tasks[0]!.title).toBe(`Task ${validTitle}`);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #5 — Recover missing schedules regardless of persisted scheduling_state", () => {
  it("repairs missing SDK alarm on duplicate delivery even when scheduling_state is 'scheduled', and preserves future retry backoff", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "SchedRepair Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "SchedRepair Rule",
        source_id: src.source.id,
        event_type: "repair.ev",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "r1", type: "record_activity", summary: "Repaired {{title}}" }],
      },
    });

    await inAgent(async (agent) => {
      const s = agent.services;
      const fakeSched = new FakeScheduler();
      const disp = new EventDispatcher({
        db: s.db,
        sources: s.eventSourcesRepo,
        events: s.eventsRepo,
        rules: s.eventRulesRepo,
        actionRuns: s.eventActionRunsRepo,
        notifications: s.notifications,
        settings: s.settings,
        activity: s.activity,
        executor: s.eventExecutor,
        classifier: s.eventClassifier,
        retention: s.eventRetention,
        scheduler: fakeSched,
      });
      const ing = new EventIngestionService({
        db: s.db,
        sources: s.eventSourcesRepo,
        events: s.eventsRepo,
        rules: s.eventRulesRepo,
        actionRuns: s.eventActionRunsRepo,
        credentials: s.eventCredentials,
        dispatcher: disp,
        executor: s.eventExecutor,
        classifier: s.eventClassifier,
        activity: s.activity,
        sessionSecret: (agent as unknown as { env: { SESSION_SECRET?: string } }).env.SESSION_SECRET,
      });

      const ext = `repair-sched-${crypto.randomUUID()}`;
      const makeReq = (id = ext) =>
        new Request(`${BASE}/api/events/ingest/${src.source.id}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${src.credential}`, "cf-connecting-ip": freshIp() },
          body: JSON.stringify({ type: "repair.ev", external_id: id, title: "Missing alarm", payload: {} }),
        });

      // 1. Ingest event -> scheduled; then wipe actual SDK alarm while leaving scheduling_state='scheduled'!
      const first = await ing.ingestWebhook(src.source.id, makeReq(), freshIp());
      expect(s.eventsRepo.require(first.event_id).scheduling_state).toBe("scheduled");
      expect(fakeSched.active.size).toBe(1);
      fakeSched.active.clear(); // Simulate lost alarm!

      // Concurrent duplicate deliveries repair missing alarm into ONE coalesced schedule & keep original event_id
      const [dup1, dup2] = await Promise.all([
        ing.ingestWebhook(src.source.id, makeReq(), freshIp()),
        ing.ingestWebhook(src.source.id, makeReq(), freshIp()),
      ]);
      expect(dup1.duplicate).toBe(true);
      expect(dup1.event_id).toBe(first.event_id);
      expect(dup2.event_id).toBe(first.event_id);
      expect(fakeSched.active.size).toBe(1);

      // Process -> executes action once
      await disp.processBatch();
      expect(s.eventsRepo.require(first.event_id).status).toBe("completed");
      expect(s.eventActionRunsRepo.listForEvent(first.event_id)).toHaveLength(1);

      // 2. Duplicate delivery for future retry_scheduled event preserves retry backoff timestamp!
      const extRetry = `repair-backoff-${crypto.randomUUID()}`;
      const futureAt = new Date(Date.now() + 180_000); // 3 minutes ahead
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);
      const { event: retryEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "SchedRepair Src",
        source_type: "generic",
        event_type: "repair.ev",
        external_id: extRetry,
        title: "Future backoff event",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });
      s.db.run(
        `UPDATE tal_events SET status = 'retry_scheduled', next_attempt_at = ?, scheduling_state = 'scheduled' WHERE id = ?`,
        futureAt.toISOString(),
        retryEv.id,
      );
      fakeSched.active.clear();

      const dupRetry = await ing.ingestWebhook(src.source.id, makeReq(extRetry), freshIp());
      expect(dupRetry.duplicate).toBe(true);
      expect(dupRetry.event_id).toBe(retryEv.id);
      expect(fakeSched.active.size).toBe(1);
      const [scheduledDate] = [...fakeSched.active.values()];
      // Alarm MUST respect future retry backoff (within 1s of futureAt, NOT pulled forward to now!)
      expect(scheduledDate!.getTime()).toBeGreaterThanOrEqual(futureAt.getTime() - 1000);
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #6 — Atomic claim-fenced execution-plan persistence", () => {
  it("rolls back all inserted action runs when markPlanCreated fails due to stale claim or cancellation", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string } }>("/api/events/sources", {
      method: "POST",
      body: { name: "PlanFence Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "PlanFence Rule",
        source_id: src.source.id,
        event_type: "fence.plan",
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "a1", type: "create_task", title: "Must rollback 1", description: "", priority: "low", due_preset: "none" },
          { id: "a2", type: "create_note", title: "Must rollback 2", content: "No" },
        ],
      },
    });

    await inAgent(async (agent) => {
      const s = agent.services;
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);

      // 1. Stale claim injected right before markPlanCreated (after action runs were inserted!) -> MUST roll back!
      const { event: ev1 } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "PlanFence Src",
        source_type: "generic",
        event_type: "fence.plan",
        external_id: `pf1-${crypto.randomUUID()}`,
        title: "Stale right before markPlanCreated",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });

      s.eventDispatcher.onBeforeMarkPlanCreated = (id) => {
        if (id === ev1.id) {
          // Simulate concurrent claim takeover / cancellation right before markPlanCreated!
          s.db.run(`UPDATE tal_events SET status = 'cancelled', lease_owner = 'other-owner' WHERE id = ?`, id);
        }
      };
      try {
        await s.eventDispatcher.processBatch();
      } finally {
        s.eventDispatcher.onBeforeMarkPlanCreated = undefined;
      }

      // Because PlanAbortError rolled back the ENTIRE SQLite transaction (including the injected
      // hook's UPDATE), plan_created_at remains NULL and ZERO orphaned action runs survive!
      expect(s.eventsRepo.require(ev1.id).plan_created_at).toBeNull();
      expect(s.eventActionRunsRepo.listForEvent(ev1.id)).toHaveLength(0);
      // Clean up ev1 lease so later tests stay isolated
      s.db.run(`UPDATE tal_events SET status = 'cancelled', lease_owner = NULL WHERE id = ?`, ev1.id);

      // 2. Event cancelled before persistExecutionPlan starts -> ZERO action runs!
      const { event: ev2 } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "PlanFence Src",
        source_type: "generic",
        event_type: "fence.plan",
        external_id: `pf2-${crypto.randomUUID()}`,
        title: "Cancelled before plan",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });
      s.eventDispatcher.onBeforeProcessEvent = (ev) => {
        if (ev.id === ev2.id) {
          s.db.run(`UPDATE tal_events SET status = 'cancelled', lease_owner = NULL WHERE id = ?`, ev.id);
        }
      };
      try {
        await s.eventDispatcher.processBatch();
      } finally {
        s.eventDispatcher.onBeforeProcessEvent = undefined;
      }
      expect(s.eventsRepo.require(ev2.id).status).toBe("cancelled");
      expect(s.eventActionRunsRepo.listForEvent(ev2.id)).toHaveLength(0);
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #7 — ignore_event finalization & aggregate status", () => {
  it("stops subsequent rules on ignore_event, marks any remaining pending runs skipped, and preserves earlier succeeded or failed effects", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "IgnoreSemantics Src", source_type: "generic" },
    });

    // Case 1: ignore_event in high-priority rule stops lower-priority rule; zero pending runs; retry rejected (409)
    const rIgnoreFirst = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Ignore First",
        source_id: src.source.id,
        event_type: "ign.first",
        priority: 10,
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "ig1", type: "ignore_event", reason: "Noisy" },
          { id: "never1", type: "create_task", title: "Never runs same rule", description: "", priority: "low", due_preset: "none" },
        ],
      },
    });
    const rSecondRule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Second Rule Blocked",
        source_id: src.source.id,
        event_type: "ign.first",
        priority: 20,
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "never2", type: "create_task", title: "Never runs rule 2", description: "", priority: "low", due_preset: "none" }],
      },
    });

    const ing1 = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "ign.first", external_id: `ign1-${crypto.randomUUID()}`, title: "Ignore first test", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id: ev1Id } = (await ing1.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const det1 = await owner.json<{ event: { status: string }; action_runs: Array<{ status: string; action_type: string }> }>(
      `/api/events/${ev1Id}`,
    );
    expect(det1.event.status).toBe("ignored");
    expect(det1.action_runs.some((r) => r.status === "pending")).toBe(false);
    expect(det1.action_runs).toHaveLength(1);
    expect((await owner.call(`/api/events/${ev1Id}/retry`, { method: "POST", body: {} })).status).toBe(409);

    // Case 2: ignore_event AFTER a succeeded action -> earlier task preserved, status is 'completed' (NOT hidden as 'ignored')
    const afterSuccessTitle = `BeforeIgnore-${crypto.randomUUID().slice(0, 8)}`;
    const rSuccessThenIgnore = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Success Then Ignore",
        source_id: src.source.id,
        event_type: "ign.after_ok",
        priority: 10,
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "t1", type: "create_task", title: afterSuccessTitle, description: "", priority: "low", due_preset: "none" },
          { id: "ig2", type: "ignore_event", reason: "Stop later rules" },
        ],
      },
    });
    const ing2 = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "ign.after_ok", external_id: `ign2-${crypto.randomUUID()}`, title: "Success then ignore", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id: ev2Id } = (await ing2.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const det2 = await owner.json<{ event: { status: string }; linked_entities: { tasks: Array<{ title: string }> } }>(
      `/api/events/${ev2Id}`,
    );
    expect(det2.event.status).toBe("completed");
    expect(det2.linked_entities.tasks).toHaveLength(1);

    // Case 3: ignore_event AFTER a failed action -> failure preserved ('failed', NOT hidden as 'ignored')
    const rFailThenIgnore = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Fail Then Ignore",
        source_id: src.source.id,
        event_type: "ign.after_fail",
        priority: 10,
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "bad1", type: "create_task", title: "{{payload.missing}}", description: "", priority: "low", due_preset: "none" },
          { id: "ig3", type: "ignore_event", reason: "Stop" },
        ],
      },
    });
    const ing3 = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "ign.after_fail", external_id: `ign3-${crypto.randomUUID()}`, title: "Fail then ignore", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id: ev3Id } = (await ing3.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const det3 = await owner.json<{ event: { status: string } }>(`/api/events/${ev3Id}`);
    expect(det3.event.status).toBe("failed");

    // Case 4: Pre-existing pending run after an ignore_event run transitions cleanly to 'skipped'
    await inAgent(async (agent) => {
      const s = agent.services;
      const srcRow = s.eventSourcesRepo.requireRow(src.source.id);
      const ruleObj = s.eventRulesRepo.require(rIgnoreFirst.rule.id);
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "IgnoreSemantics Src",
        source_type: "generic",
        event_type: "ign.preplanned",
        external_id: `ign4-${crypto.randomUUID()}`,
        title: "Pre-planned trailing run",
        description: "",
        payload: {},
        occurred_at: null,
        source_auth_revision: srcRow.authorization_revision,
      });
      s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: ruleObj.id,
        rule_name: ruleObj.name,
        rule_version: ruleObj.version,
        action_id: "ig1",
        action_type: "ignore_event",
        action_config: { id: "ig1", type: "ignore_event", reason: "Stop" },
        source_auth_revision: srcRow.authorization_revision,
        status: "pending",
        idempotency_key: `${event.id}:${ruleObj.id}:ig1`,
      });
      const trailing = s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: ruleObj.id,
        rule_name: ruleObj.name,
        rule_version: ruleObj.version,
        action_id: "never1",
        action_type: "create_task",
        action_config: { id: "never1", type: "create_task", title: "Should skip", description: "", priority: "low", due_preset: "none" },
        source_auth_revision: srcRow.authorization_revision,
        status: "pending",
        idempotency_key: `${event.id}:${ruleObj.id}:never1`,
      });
      s.db.run(`UPDATE tal_events SET plan_created_at = ? WHERE id = ?`, new Date().toISOString(), event.id);
      await s.eventDispatcher.processBatch();
      expect(s.eventsRepo.require(event.id).status).toBe("ignored");
      expect(s.eventActionRunsRepo.require(trailing.id).status).toBe("skipped");
    });

    await owner.call(`/api/events/rules/${rIgnoreFirst.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/rules/${rSecondRule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/rules/${rSuccessThenIgnore.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/rules/${rFailThenIgnore.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #8 — Visible action execution limit ceiling", () => {
  it("executes exactly maxActionsPerEvent (15) with no warning, and records visible plan_warning when excess actions are omitted", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "LimitVis Src", source_type: "generic" },
    });

    // Create 4 rules × 5 actions = 20 actions (exceeding ceiling of 15 by 5)
    const ruleIds: string[] = [];
    for (let r = 1; r <= 4; r++) {
      const actions = Array.from({ length: 5 }, (_, i) => ({
        id: `r${r}a${i + 1}`,
        type: "record_activity" as const,
        summary: `Rule ${r} Action ${i + 1}`,
      }));
      const created = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
        method: "POST",
        body: {
          name: `Limit Rule ${r}`,
          source_id: src.source.id,
          event_type: r <= 3 ? "lim.*" : "lim.over",
          priority: r * 10,
          conditions: { logic: "and", conditions: [] },
          actions,
        },
      });
      ruleIds.push(created.rule.id);
    }

    // 1. Exactly 15 actions (3 rules × 5) -> NO plan_warning
    const ingExact = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "lim.exact", external_id: `lim-ex-${crypto.randomUUID()}`, title: "Exact 15", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id: exactId } = (await ingExact.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const detExact = await owner.json<{ event: { status: string; plan_warning: string | null }; action_runs: unknown[] }>(
      `/api/events/${exactId}`,
    );
    expect(detExact.event.status).toBe("completed");
    expect(detExact.action_runs).toHaveLength(EVENT_LIMITS.maxActionsPerEvent);
    expect(detExact.event.plan_warning).toBeNull();

    // 2. 20 matching actions (4 rules × 5) -> top-priority 15 run, 5 omitted, clear plan_warning visible!
    const ingOver = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "lim.over", external_id: `lim-ov-${crypto.randomUUID()}`, title: "Over 20", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id: overId } = (await ingOver.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    const detOver = await owner.json<{
      event: { status: string; plan_warning: string | null };
      action_runs: Array<{ rule_name: string }>;
    }>(`/api/events/${overId}`);
    expect(detOver.action_runs).toHaveLength(EVENT_LIMITS.maxActionsPerEvent);
    expect(detOver.action_runs.every((r) => r.rule_name !== "Limit Rule 4")).toBe(true);
    expect(detOver.event.plan_warning).toContain("15");
    expect(detOver.event.plan_warning).toContain("5 additional actions omitted");

    for (const id of ruleIds) await owner.call(`/api/events/rules/${id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P3 #9 — Lazy approval expiration maintenance", () => {
  it("reconciles expired approvals lazily when owner views approvals or Today without dispatcher activity", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "LazyExp Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "LazyExp Rule",
        source_id: src.source.id,
        event_type: "exp.lazy",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "m1", type: "propose_memory", content: "Lazy {{title}}", category: "fact" }],
      },
    });

    const ing = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "exp.lazy", external_id: `lexp-${crypto.randomUUID()}`, title: "Will expire", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    const { event_id } = (await ing.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });

    // Backdate approval_expires_at in SQLite without running dispatcher
    await inAgent((agent) => {
      agent.services.db.run(
        `UPDATE tal_event_action_runs SET approval_expires_at = ? WHERE event_id = ?`,
        "2020-01-01T00:00:00.000Z",
        event_id,
      );
    });

    // Reading /api/events/approvals lazily expires & hides it; Today count also drops to 0
    const appList = await owner.json<{ approvals: Array<{ event: { id: string } }> }>("/api/events/approvals");
    expect(appList.approvals.some((a) => a.event.id === event_id)).toBe(false);
    const today = await inAgent((a) => buildToday(a.services));
    expect(today.events?.pending_approvals).toBe(0);

    const det = await owner.json<{ event: { status: string }; action_runs: Array<{ id: string; status: string }> }>(
      `/api/events/${event_id}`,
    );
    expect(det.event.status).toBe("cancelled");
    expect(det.action_runs[0]!.status).toBe("cancelled");
    expect((await owner.call(`/api/events/approvals/${det.action_runs[0]!.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P3 #11 — Migration 13 compatibility (fresh install, v12 -> v13 upgrade, idempotency)", () => {
  it("supports fresh v0->v13 install, v12->v13 upgrade preserving personal data, idempotent re-run, and schema constraints", async () => {
    const stub = await getAgentByName(
      (env as unknown as { TalorysAgent: DurableObjectNamespace<TalorysAgent> }).TalorysAgent,
      `migration-v12-upgrade-${crypto.randomUUID().slice(0, 8)}`,
    );
    await runInDurableObject(stub, async (agent: TalorysAgent) => {
      const db: Database = agent.services.db;

      // 1. Fresh DO starts cleanly at LATEST_SCHEMA_VERSION (>= 13) and re-run is idempotent
      expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);

      // 2. Simulate upgrading from a v12 (v0.3.0) database with pre-existing personal data
      const task = agent.services.tasks.create({ title: "Pre-upgrade task" });
      const note = agent.services.notes.create({ title: "Pre-upgrade note", content: "Intact" });
      const mem = agent.services.memories.create({ content: "Pre-upgrade memory", category: "fact", source: "manual" });

      db.run(`DROP TABLE IF EXISTS tal_event_action_runs`);
      db.run(`DROP TABLE IF EXISTS tal_event_dedup`);
      db.run(`DROP TABLE IF EXISTS tal_event_daily_counts`);
      db.run(`DROP TABLE IF EXISTS tal_event_rules`);
      db.run(`DROP TABLE IF EXISTS tal_events`);
      db.run(`DROP TABLE IF EXISTS tal_event_sources`);
      db.run(`UPDATE tal_schema SET version = 12 WHERE id = 1`);
      expect(schemaVersion(db)).toBe(12);

      // Upgrade v12 -> v13, then up to LATEST_SCHEMA_VERSION
      expect(migrate(db, MIGRATIONS.filter((m) => m.version <= 13))).toBe(13);
      expect(schemaVersion(db)).toBe(13);
      expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

      // Personal tasks, notes, and memories remain completely intact
      expect(agent.services.tasks.get(task.id)?.title).toBe("Pre-upgrade task");
      expect(agent.services.notes.get(note.id)?.content).toBe("Intact");
      expect(agent.services.memories.get(mem.id)?.content).toBe("Pre-upgrade memory");

      // All Migration 13 tables & key constraints exist
      const tables = db
        .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tal_event%'`)
        .map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "tal_event_sources",
          "tal_events",
          "tal_event_rules",
          "tal_event_action_runs",
          "tal_event_dedup",
          "tal_event_daily_counts",
        ]),
      );

      const indexes = db
        .all<{ name: string; sql: string | null }>(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'tal_event%'`);
      const liveUnique = indexes.find((i) => i.name === "tal_events_source_ext_live");
      expect(liveUnique).toBeTruthy();
      expect(liveUnique?.sql).toContain("WHERE is_imported = 0");

      const v12 = MIGRATIONS.filter((m) => m.version <= 12);
      const v13 = MIGRATIONS.find((m) => m.version === 13);
      expect(v12).toHaveLength(12);
      expect(v13).toBeTruthy();
      for (const stmt of v13!.statements) {
        expect(stmt).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS tal_event/i);
      }
    });
  });
});
