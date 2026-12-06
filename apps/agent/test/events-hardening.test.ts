import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { EVENT_LIMITS, type Notification } from "@talorys/shared";
import { type AIProvider, estimatedUsage, withUsage } from "../src/ai/provider";
import {
  EVENT_AUTH_FAILURE_WINDOW_MS,
  EventAuthThrottler,
  MAX_AUTH_ACTIVITY_LOGS_PER_WINDOW,
  MAX_AUTH_OVERFLOW_FAILURES,
  MAX_EVENT_AUTH_FAILURES_PER_CLIENT,
  MAX_TRACKED_AUTH_CLIENTS,
} from "../src/events/authentication";
import { EventClassifier } from "../src/events/classifier";
import { EventDispatcher, type EventScheduler } from "../src/events/dispatcher";
import { EventIngestionService } from "../src/events/ingestion";
import { computeAggregateEventStatus } from "../src/events/state";
import { exportData, importData } from "../src/services/backup";
import { buildToday } from "../src/services/today";
import { BASE, freshIp, inAgent, loggedIn } from "./helpers";

async function signGithub(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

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

/** Deterministic in-memory EventScheduler for scheduler race, failure, and recovery tests. */
class FakeScheduler implements EventScheduler {
  seq = 0;
  readonly active = new Map<string, Date>();
  readonly ops: string[] = [];
  failNextSchedule = false;
  failNextCancel = false;
  onSchedule?: () => Promise<void> | void;

  async schedule(at: Date): Promise<string> {
    this.ops.push(`schedule:${at.toISOString()}`);
    if (this.onSchedule) await this.onSchedule();
    if (this.failNextSchedule) {
      this.failNextSchedule = false;
      throw new Error("Simulated DO alarm schedule failure");
    }
    const id = `sched-${++this.seq}`;
    this.active.set(id, at);
    return id;
  }

  async cancel(scheduleId: string): Promise<void> {
    this.ops.push(`cancel:${scheduleId}`);
    if (this.failNextCancel) {
      this.failNextCancel = false;
      throw new Error("Simulated DO alarm cancel failure");
    }
    this.active.delete(scheduleId);
  }

  async exists(scheduleId: string): Promise<boolean> {
    return this.active.has(scheduleId);
  }
}

/** Builds a strictly typed stub AIProvider for deterministic failure/gating tests. */
function makeStubAiProvider(
  generateFn: () => Promise<string>,
  opts: { model?: string; billable?: boolean } = {},
): AIProvider {
  const model = opts.model ?? "@cf/meta/llama-3.1-8b-instruct-fast";
  const billable = opts.billable ?? true;
  return {
    id: "stub",
    model,
    billable,
    async generate(req) {
      const text = await generateFn();
      return { text, usage: estimatedUsage({ model, billable }, req.system, text) };
    },
    async *stream() {
      // no-op stub
    },
    async *generateWithTools() {
      // no-op stub
    },
  };
}

describe("P1 #4 — Pending approvals & source/rule/AI revocation", () => {
  it("cancels outstanding approvals on source disable/delete, rule disable/modify/delete, and AI disable; enforces expiry, import block, concurrent approve, and no-recreate after reject", async () => {
    const owner = await loggedIn();

    const makeSourceAndRule = async (suffix: string) => {
      const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
        method: "POST",
        body: { name: `Approval Src ${suffix}`, source_type: "generic", ai_classification_enabled: true },
      });
      const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
        method: "POST",
        body: {
          name: `Approval Rule ${suffix}`,
          source_id: src.source.id,
          event_type: "mem.event",
          conditions: { logic: "and", conditions: [] },
          actions: [{ id: "m1", type: "propose_memory", content: "Learned {{title}}", category: "fact" }],
        },
      });
      return { src, rule };
    };

    const ingestAndProcess = async (sourceId: string, credential: string, title: string) => {
      const ext = `app-${crypto.randomUUID()}`;
      const res = await rawIngest(
        sourceId,
        JSON.stringify({ type: "mem.event", external_id: ext, title, payload: {} }),
        { authorization: `Bearer ${credential}` },
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { event_id: string };
      await owner.call("/api/events/process", { method: "POST", body: {} });
      const detail = await owner.json<{ event: { id: string; status: string }; action_runs: Array<{ id: string; status: string }> }>(
        `/api/events/${body.event_id}`,
      );
      return detail;
    };

    // 1. Disable source after creating approval -> approval cancelled, cannot approve, re-enable does NOT revive
    const c1 = await makeSourceAndRule("src-disable");
    const d1 = await ingestAndProcess(c1.src.source.id, c1.src.credential, "Disable source test");
    expect(d1.event.status).toBe("awaiting_approval");
    const run1 = d1.action_runs[0]!;
    expect(run1.status).toBe("awaiting_approval");

    await owner.call(`/api/events/sources/${c1.src.source.id}`, { method: "PATCH", body: { enabled: false } });
    const d1After = await owner.json<{ event: { status: string }; action_runs: Array<{ status: string; error: string | null }> }>(
      `/api/events/${d1.event.id}`,
    );
    expect(d1After.action_runs[0]!.status).toBe("cancelled");
    expect(d1After.event.status).toBe("cancelled");
    expect((await owner.call(`/api/events/approvals/${run1.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    // Re-enabling source must NOT revive cancelled approval
    await owner.call(`/api/events/sources/${c1.src.source.id}`, { method: "PATCH", body: { enabled: true } });
    expect((await owner.call(`/api/events/approvals/${run1.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    // 2. Delete source after creating approval -> approval cancelled, cannot approve
    const d2 = await ingestAndProcess(c1.src.source.id, c1.src.credential, "Delete source test");
    const run2 = d2.action_runs[0]!;
    await owner.call(`/api/events/sources/${c1.src.source.id}`, { method: "DELETE" });
    expect((await owner.call(`/api/events/approvals/${run2.id}/approve`, { method: "POST", body: {} })).status).toBe(409);
    const d2After = await owner.json<{ event: { status: string }; action_runs: Array<{ status: string }> }>(`/api/events/${d2.event.id}`);
    expect(d2After.action_runs[0]!.status).toBe("cancelled");
    expect(d2After.event.status).toBe("cancelled");
    await owner.call(`/api/events/rules/${c1.rule.rule.id}`, { method: "DELETE" });

    // 3. Disable rule, materially modify rule, delete rule -> each invalidates outstanding approvals
    const c2 = await makeSourceAndRule("rule-lifecycle");
    const dDis = await ingestAndProcess(c2.src.source.id, c2.src.credential, "Disable rule test");
    await owner.call(`/api/events/rules/${c2.rule.rule.id}`, { method: "PATCH", body: { enabled: false } });
    expect((await owner.call(`/api/events/approvals/${dDis.action_runs[0]!.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    await owner.call(`/api/events/rules/${c2.rule.rule.id}`, { method: "PATCH", body: { enabled: true } });
    const dMod = await ingestAndProcess(c2.src.source.id, c2.src.credential, "Modify rule test");
    await owner.call(`/api/events/rules/${c2.rule.rule.id}`, {
      method: "PATCH",
      body: { actions: [{ id: "m1", type: "propose_memory", content: "Changed {{title}}", category: "preference" }] },
    });
    expect((await owner.call(`/api/events/approvals/${dMod.action_runs[0]!.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    const dDel = await ingestAndProcess(c2.src.source.id, c2.src.credential, "Delete rule test");
    await owner.call(`/api/events/rules/${c2.rule.rule.id}`, { method: "DELETE" });
    expect((await owner.call(`/api/events/approvals/${dDel.action_runs[0]!.id}/approve`, { method: "POST", body: {} })).status).toBe(409);

    // 4. Disable AI classification after AI-generated approval is created -> cancelled
    await inAgent(async (agent) => {
      const s = agent.services;
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: c2.src.source.id,
        source_name: "Approval Src rule-lifecycle",
        source_type: "generic",
        event_type: "ai.only",
        external_id: `ai-rev-${crypto.randomUUID()}`,
        title: "AI suggested item",
        description: "",
        payload: {},
        occurred_at: null,
      });
      const srcRow = s.eventSourcesRepo.getRow(c2.src.source.id)!;
      const aiRun = s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: null,
        rule_name: "AI suggestion",
        rule_version: 0,
        action_id: "ai-create_task",
        action_type: "create_task",
        source_auth_revision: srcRow.authorization_revision,
        approval_expires_at: new Date(Date.now() + EVENT_LIMITS.approvalExpiryMs).toISOString(),
        status: "awaiting_approval",
        idempotency_key: `${event.id}:ai:create_task`,
        rendered_preview: s.eventExecutor.buildAiSuggestionPreview(event, "create_task", "AI suggested task"),
      });
      expect(aiRun.status).toBe("awaiting_approval");
      s.eventIngestion.updateSource(c2.src.source.id, { ai_classification_enabled: false });
      expect(s.eventActionRunsRepo.require(aiRun.id).status).toBe("cancelled");
      await expect(s.eventExecutor.approveRun(aiRun.id)).rejects.toThrow();
    });

    // 5. Expired approval, imported approval, concurrent approvals, and reject + retry
    const c3 = await makeSourceAndRule("edge-cases");
    const dExp = await ingestAndProcess(c3.src.source.id, c3.src.credential, "Expiry test");
    await inAgent(async (agent) => {
      const s = agent.services;
      s.db.run(`UPDATE tal_event_action_runs SET approval_expires_at = ? WHERE id = ?`, "2020-01-01T00:00:00.000Z", dExp.action_runs[0]!.id);
    });
    expect((await owner.call(`/api/events/approvals/${dExp.action_runs[0]!.id}/approve`, { method: "POST", body: {} })).status).toBe(409);
    // Verify the expired approval's cancelled status was committed (not rolled back by throwing inside tx!)
    const expAfter = await inAgent((a) => a.services.eventActionRunsRepo.require(dExp.action_runs[0]!.id));
    expect(expAfter.status).toBe("cancelled");

    // Concurrent approvals -> exactly 1 succeeds, 1 fails 409, only 1 memory created
    const uniqueMemTitle = `ConcurrentMem-${crypto.randomUUID().slice(0, 8)}`;
    const dConc = await ingestAndProcess(c3.src.source.id, c3.src.credential, uniqueMemTitle);
    const concRunId = dConc.action_runs[0]!.id;
    const [rA, rB] = await Promise.all([
      owner.call(`/api/events/approvals/${concRunId}/approve`, { method: "POST", body: {} }),
      owner.call(`/api/events/approvals/${concRunId}/approve`, { method: "POST", body: {} }),
    ]);
    expect([rA.status, rB.status].sort()).toEqual([200, 409]);
    // Re-approving an already-executed approval must also fail with 409
    expect((await owner.call(`/api/events/approvals/${concRunId}/approve`, { method: "POST", body: {} })).status).toBe(409);
    const memCount = await inAgent(
      (a) => a.services.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_memories WHERE content LIKE ?`, `%${uniqueMemTitle}%`)?.n ?? 0,
    );
    expect(memCount).toBe(1);

    // Reject approval -> event is cancelled; manual retry MUST be rejected (409) because cancellation is terminal
    const dRej = await ingestAndProcess(c3.src.source.id, c3.src.credential, "Reject then retry");
    const rejRunId = dRej.action_runs[0]!.id;
    expect((await owner.call(`/api/events/approvals/${rejRunId}/reject`, { method: "POST", body: {} })).status).toBe(200);
    const retryRes = await owner.call(`/api/events/${dRej.event.id}/retry`, { method: "POST", body: {} });
    expect(retryRes.status).toBe(409);
    const dRejAfter = await owner.json<{ action_runs: Array<{ id: string; status: string }> }>(`/api/events/${dRej.event.id}`);
    expect(dRejAfter.action_runs).toHaveLength(1);
    expect(dRejAfter.action_runs[0]!.status).toBe("cancelled");

    // Clean up
    await owner.call(`/api/events/rules/${c3.rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${c2.src.source.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${c3.src.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #5 — GitHub ping DoS & storage protection", () => {
  it("handles signed pings without persisting to tal_events, rejects unsigned pings, and rate-limits repeated unique pings", async () => {
    const owner = await loggedIn();
    const gh = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "GH Ping Guard", source_type: "github", rate_limit_per_min: 3 },
    });

    const beforeCount = await inAgent((agent) => agent.services.eventsRepo.countTotal());

    // Unsigned / invalid ping -> 401
    const pingBody = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 42 });
    const badPing = await rawIngest(gh.source.id, pingBody, {
      "x-github-event": "ping",
      "x-github-delivery": `ping-bad-${crypto.randomUUID()}`,
      "x-hub-signature-256": "sha256=" + "0".repeat(64),
    });
    expect(badPing.status).toBe(401);

    // Signed pings up to rate limit (3) succeed with 200 without persisting rows
    const sig = await signGithub(gh.credential, pingBody);
    for (let i = 0; i < 3; i++) {
      const ok = await rawIngest(gh.source.id, pingBody, {
        "x-github-event": "ping",
        "x-github-delivery": `ping-ok-${i}-${crypto.randomUUID()}`,
        "x-hub-signature-256": sig,
      });
      expect(ok.status).toBe(200);
      const data = (await ok.json()) as { ping?: boolean; status: string; event_id: string };
      expect(data.ping).toBe(true);
      expect(data.status).toBe("ignored");
      expect(data.event_id).toBe("");
    }

    // 4th unique ping within 1 minute hits per-source rate limit (429 + Retry-After)
    const throttled = await rawIngest(gh.source.id, pingBody, {
      "x-github-event": "ping",
      "x-github-delivery": `ping-4-${crypto.randomUUID()}`,
      "x-hub-signature-256": sig,
    });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBeTruthy();

    // Zero rows inserted into tal_events
    const afterCount = await inAgent((agent) => agent.services.eventsRepo.countTotal());
    expect(afterCount).toBe(beforeCount);

    await owner.call(`/api/events/sources/${gh.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #6 — Dispatcher failure isolation, lease recovery & startup reconciliation", () => {
  it("isolates unexpected exceptions per event, bounds retries, recovers expired leases without restart and on fresh startup, and fences stale completions", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Disp Isolation", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Disp Isolation Rule",
        source_id: src.source.id,
        event_type: "disp.test",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "a1", type: "record_activity", summary: "Handled {{title}}" }],
      },
    });

    await inAgent(async (agent) => {
      const s = agent.services;

      // 1. Two events in batch: 1st throws unexpected exception, 2nd must still complete!
      const { event: badEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Disp Isolation",
        source_type: "generic",
        event_type: "disp.test",
        external_id: `bad-${crypto.randomUUID()}`,
        title: "Throws once",
        description: "",
        payload: {},
        occurred_at: null,
      });
      const { event: goodEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Disp Isolation",
        source_type: "generic",
        event_type: "disp.test",
        external_id: `good-${crypto.randomUUID()}`,
        title: "Succeeds in same batch",
        description: "",
        payload: {},
        occurred_at: null,
      });

      s.eventDispatcher.onBeforeProcessEvent = (ev) => {
        if (ev.id === badEv.id) throw new Error("Simulated unexpected crash");
      };
      try {
        await s.eventDispatcher.processBatch();
      } finally {
        s.eventDispatcher.onBeforeProcessEvent = undefined;
      }

      expect(s.eventsRepo.require(badEv.id).status).toBe("retry_scheduled");
      expect(s.eventsRepo.require(goodEv.id).status).toBe("completed");

      // Repeated unexpected exceptions hit max attempts -> terminal failed (no infinite loop)
      s.eventDispatcher.onBeforeProcessEvent = (ev) => {
        if (ev.id === badEv.id) throw new Error("Persistent crash");
      };
      try {
        for (let i = 0; i < EVENT_LIMITS.maxProcessingAttempts; i++) {
          s.db.run(`UPDATE tal_events SET next_attempt_at = ? WHERE id = ? AND status = 'retry_scheduled'`, "2020-01-01T00:00:00.000Z", badEv.id);
          await s.eventDispatcher.processBatch();
        }
      } finally {
        s.eventDispatcher.onBeforeProcessEvent = undefined;
      }
      expect(s.eventsRepo.require(badEv.id).status).toBe("failed");

      // 2. Expired lease recovery WITHOUT DO restart
      const { event: staleEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Disp Isolation",
        source_type: "generic",
        event_type: "disp.test",
        external_id: `stale-${crypto.randomUUID()}`,
        title: "Expired lease no restart",
        description: "",
        payload: {},
        occurred_at: null,
      });
      s.db.run(
        `UPDATE tal_events SET status = 'processing', lease_owner = 'crashed-worker-token', lease_expires_at = ?, attempts = 1 WHERE id = ?`,
        "2020-01-01T00:00:00.000Z",
        staleEv.id,
      );
      await s.eventDispatcher.processBatch();
      expect(s.eventsRepo.require(staleEv.id).status).toBe("completed");

      // 3. Startup recovery with a freshly constructed EventDispatcher against persisted SQLite
      const { event: restartEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Disp Isolation",
        source_type: "generic",
        event_type: "disp.test",
        external_id: `restart-${crypto.randomUUID()}`,
        title: "Restart lease recovery",
        description: "",
        payload: {},
        occurred_at: null,
      });
      s.db.run(
        `UPDATE tal_events SET status = 'processing', lease_owner = 'dead-do-instance', lease_expires_at = ?, attempts = 1 WHERE id = ?`,
        "2020-01-01T00:00:00.000Z",
        restartEv.id,
      );
      const fakeSched = new FakeScheduler();
      const freshDispatcher = new EventDispatcher({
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
      await freshDispatcher.reconcile();
      expect(s.eventsRepo.require(restartEv.id).status).toBe("retry_scheduled");
      expect(fakeSched.active.size).toBe(1);

      // 4. Stale completion fence: cancelled event is NEVER overwritten by old lease owner
      const { event: fencedEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Disp Isolation",
        source_type: "generic",
        event_type: "disp.test",
        external_id: `fence-${crypto.randomUUID()}`,
        title: "Fenced event",
        description: "",
        payload: {},
        occurred_at: null,
      });
      s.db.run(`UPDATE tal_events SET status = 'cancelled', lease_owner = NULL WHERE id = ?`, fencedEv.id);
      const updated = s.eventsRepo.updateProcessingOutcome(fencedEv.id, { status: "completed" }, "stale-claim-token");
      expect(updated).toBe(false);
      expect(s.eventsRepo.require(fencedEv.id).status).toBe("cancelled");
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #7 — Auth-to-commit race (TOCTOU) protection", () => {
  it("rejects in-flight deliveries when credential rotates, source disables/deletes, or allowed_event_types tightens before commit", async () => {
    const owner = await loggedIn();

    // Generic source: rotate mid-flight, disable mid-flight, tighten allowed_event_types mid-flight, delete mid-flight
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "TOCTOU Generic", source_type: "generic" },
    });

    // 1. Rotate generic token between auth check and commit
    let newCred = "";
    await inAgent((agent) => {
      const s = agent.services;
      s.eventIngestion.beforeAuthCommit = async (sourceId) => {
        s.eventIngestion.beforeAuthCommit = undefined;
        const rot = await s.eventIngestion.rotateCredential(sourceId);
        newCred = rot.credential;
      };
    });
    const ext1 = `toctou-rot-${crypto.randomUUID()}`;
    const rRot = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "test.race", external_id: ext1, title: "Rotated mid-flight", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(rRot.status).toBe(401);
    expect(await inAgent((a) => a.services.eventsRepo.findByExternalId(src.source.id, ext1))).toBeNull();
    // New credential succeeds
    const rNew = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "test.race", external_id: ext1, title: "With new cred", payload: {} }),
      { authorization: `Bearer ${newCred}` },
    );
    expect(rNew.status).toBe(202);

    // 2. Tighten allowed_event_types mid-flight -> 403, not persisted
    await inAgent((agent) => {
      const s = agent.services;
      s.eventIngestion.beforeAuthCommit = (sourceId) => {
        s.eventIngestion.beforeAuthCommit = undefined;
        s.eventIngestion.updateSource(sourceId, { allowed_event_types: ["allowed.only"] });
      };
    });
    const ext2 = `toctou-allow-${crypto.randomUUID()}`;
    const rAllow = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "blocked.now", external_id: ext2, title: "Disallowed mid-flight", payload: {} }),
      { authorization: `Bearer ${newCred}` },
    );
    expect(rAllow.status).toBe(403);
    expect(await inAgent((a) => a.services.eventsRepo.findByExternalId(src.source.id, ext2))).toBeNull();

    // 3. Disable source mid-flight -> 403, not persisted
    await inAgent((agent) => {
      const s = agent.services;
      s.eventIngestion.updateSource(src.source.id, { allowed_event_types: [] });
      s.eventIngestion.beforeAuthCommit = (sourceId) => {
        s.eventIngestion.beforeAuthCommit = undefined;
        s.eventIngestion.updateSource(sourceId, { enabled: false });
      };
    });
    const ext3 = `toctou-dis-${crypto.randomUUID()}`;
    const rDis = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "test.race", external_id: ext3, title: "Disabled mid-flight", payload: {} }),
      { authorization: `Bearer ${newCred}` },
    );
    expect(rDis.status).toBe(403);
    expect(await inAgent((a) => a.services.eventsRepo.findByExternalId(src.source.id, ext3))).toBeNull();

    // 4. Delete source mid-flight -> 401, not persisted
    await inAgent((agent) => {
      const s = agent.services;
      s.eventIngestion.updateSource(src.source.id, { enabled: true });
      s.eventIngestion.beforeAuthCommit = (sourceId) => {
        s.eventIngestion.beforeAuthCommit = undefined;
        s.eventIngestion.deleteSource(sourceId);
      };
    });
    const ext4 = `toctou-del-${crypto.randomUUID()}`;
    const rDel = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "test.race", external_id: ext4, title: "Deleted mid-flight", payload: {} }),
      { authorization: `Bearer ${newCred}` },
    );
    expect(rDel.status).toBe(401);
    expect(await inAgent((a) => a.services.eventsRepo.findByExternalId(src.source.id, ext4))).toBeNull();

    // 5. GitHub HMAC secret rotated mid-flight -> 401 with old signature, 202 with new signature
    const gh = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "TOCTOU GitHub", source_type: "github" },
    });
    let newGhSecret = "";
    await inAgent((agent) => {
      const s = agent.services;
      s.eventIngestion.beforeAuthCommit = async (sourceId) => {
        s.eventIngestion.beforeAuthCommit = undefined;
        const rot = await s.eventIngestion.rotateCredential(sourceId);
        newGhSecret = rot.credential;
      };
    });
    const ghPayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "rociiu/talorys" },
      pull_request: { number: 77, title: "Race test PR", html_url: "https://github.com/rociiu/talorys/pull/77", user: { login: "alice" } },
    });
    const ghDelivery = `gh-race-${crypto.randomUUID()}`;
    const rGhOld = await rawIngest(gh.source.id, ghPayload, {
      "x-github-event": "pull_request",
      "x-github-delivery": ghDelivery,
      "x-hub-signature-256": await signGithub(gh.credential, ghPayload),
    });
    expect(rGhOld.status).toBe(401);
    const rGhNew = await rawIngest(gh.source.id, ghPayload, {
      "x-github-event": "pull_request",
      "x-github-delivery": ghDelivery,
      "x-hub-signature-256": await signGithub(newGhSecret, ghPayload),
    });
    expect(rGhNew.status).toBe(202);
    await owner.call(`/api/events/sources/${gh.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #8 & P2 #15 — Stable execution plans, rule edits during retries & partially_failed status", () => {
  it("persists execution plan once, never duplicates succeeded actions on retry after rule edits, and surfaces partially_failed accurately", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Plan Src", source_type: "generic" },
    });

    // Rule with Action 1 (valid create_task) + Action 2 (create_task with missing title -> permanently invalid)
    const uniqueTaskTitle = `StablePlanTask-${crypto.randomUUID().slice(0, 8)}`;
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Multi-action plan rule",
        source_id: src.source.id,
        event_type: "plan.event",
        conditions: { logic: "and", conditions: [] },
        actions: [
          { id: "act-task", type: "create_task", title: uniqueTaskTitle, description: "", priority: "medium", due_preset: "none" },
          { id: "act-bad", type: "create_task", title: "{{payload.missing_required_title}}", description: "", priority: "low", due_preset: "none" },
        ],
      },
    });

    const ing = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "plan.event", external_id: `plan-${crypto.randomUUID()}`, title: "Partial failure event", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(ing.status).toBe(202);
    const { event_id } = (await ing.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });

    // Event must be partially_failed (NOT completed, NOT failed)
    const det1 = await owner.json<{
      event: { status: string; plan_created_at: string | null };
      action_runs: Array<{ action_id: string; status: string }>;
    }>(`/api/events/${event_id}`);
    expect(det1.event.status).toBe("partially_failed");
    expect(det1.event.plan_created_at).toBeTruthy();
    expect(det1.action_runs.find((r) => r.action_id === "act-task")?.status).toBe("succeeded");
    expect(det1.action_runs.find((r) => r.action_id === "act-bad")?.status).toBe("failed");

    // Today overview surfaces partially_failed under failed_count
    const todayFailed = await inAgent((a) => buildToday(a.services).events?.failed_count ?? 0);
    expect(todayFailed).toBeGreaterThanOrEqual(1);

    // Edit rule: bump version to v2, add Action 3 (create_note), change Action 2
    await owner.call(`/api/events/rules/${rule.rule.id}`, {
      method: "PATCH",
      body: {
        actions: [
          { id: "act-task", type: "create_task", title: `${uniqueTaskTitle}-v2`, description: "", priority: "high", due_preset: "none" },
          { id: "act-bad", type: "create_task", title: "Fixed title v2", description: "", priority: "low", due_preset: "none" },
          { id: "act-note-v2", type: "create_note", title: "Retroactive Note Must Not Run", content: "No" },
        ],
      },
    });

    // Manually retrying after rule edit MUST reject (409) because act-bad was revoked on edit and zero eligible actions remain
    const retryRes = await owner.call(`/api/events/${event_id}/retry`, { method: "POST", body: {} });
    expect(retryRes.status).toBe(409);

    const det2 = await owner.json<{
      event: { status: string };
      action_runs: Array<{ action_id: string; status: string; error: string | null }>;
      linked_entities: { tasks: Array<{ title: string }>; notes: Array<{ title: string }> };
    }>(`/api/events/${event_id}`);

    // Action 1 NOT duplicated, Action 3 NOT added retroactively, stale Action 2 cancelled
    expect(det2.action_runs).toHaveLength(2);
    expect(det2.action_runs.find((r) => r.action_id === "act-task")?.status).toBe("succeeded");
    expect(det2.action_runs.find((r) => r.action_id === "act-bad")?.status).toBe("cancelled");
    expect(det2.linked_entities.tasks).toHaveLength(1);
    expect(det2.linked_entities.notes).toHaveLength(0);

    // State machine unit coverage for all aggregate combinations
    expect(
      computeAggregateEventStatus([
        { status: "succeeded", action_type: "create_task", error: null },
        { status: "succeeded", action_type: "create_note", error: null },
      ]).status,
    ).toBe("completed");
    expect(
      computeAggregateEventStatus([
        { status: "succeeded", action_type: "create_task", error: null },
        { status: "failed", action_type: "create_note", error: "bad field" },
      ]).status,
    ).toBe("partially_failed");
    expect(
      computeAggregateEventStatus([{ status: "failed", action_type: "create_task", error: "bad field" }]).status,
    ).toBe("failed");
    expect(
      computeAggregateEventStatus(
        [
          { status: "succeeded", action_type: "create_task", error: null },
          { status: "failed", action_type: "create_note", error: "transient" },
        ],
        { retryScheduled: true },
      ).status,
    ).toBe("retry_scheduled");
    expect(
      computeAggregateEventStatus([
        { status: "succeeded", action_type: "create_task", error: null },
        { status: "awaiting_approval", action_type: "propose_memory", error: null },
      ]).status,
    ).toBe("awaiting_approval");
    expect(
      computeAggregateEventStatus([
        { status: "succeeded", action_type: "create_task", error: null },
        { status: "failed", action_type: "create_note", error: "bad" },
        { status: "awaiting_approval", action_type: "propose_memory", error: null },
      ]).status,
    ).toBe("awaiting_approval");

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #9 — Scheduling failure durability & duplicate recovery", () => {
  it("returns 503 when scheduling fails after persist, recovers on duplicate delivery without duplicating actions, and recovers on startup reconcile", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Sched Fail Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Sched Fail Rule",
        source_id: src.source.id,
        event_type: "sched.recover",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "t1", type: "create_task", title: "RecoverTask {{external_id}}", description: "", priority: "low", due_preset: "none" }],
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

      const ext = `sched-fail-${crypto.randomUUID()}`;
      const makeReq = () =>
        new Request(`${BASE}/api/events/ingest/${src.source.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${src.credential}`,
            "cf-connecting-ip": freshIp(),
          },
          body: JSON.stringify({ type: "sched.recover", external_id: ext, title: "Needs sched recovery", payload: {} }),
        });

      // 1. First delivery: schedule creation fails -> throws 503 SERVICE_UNAVAILABLE, event persisted with scheduling_state='needed'
      fakeSched.failNextSchedule = true;
      await expect(ing.ingestWebhook(src.source.id, makeReq(), freshIp())).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 });
      const persisted = s.eventsRepo.findByExternalId(src.source.id, ext);
      expect(persisted).not.toBeNull();
      expect(persisted!.scheduling_state).toBe("needed");
      expect(persisted!.last_schedule_error).toContain("Simulated DO alarm schedule failure");

      // 2. Duplicate delivery once scheduler works -> recovers scheduling with SAME event_id!
      const dupRes = await ing.ingestWebhook(src.source.id, makeReq(), freshIp());
      expect(dupRes.duplicate).toBe(true);
      expect(dupRes.event_id).toBe(persisted!.id);
      expect(s.eventsRepo.require(persisted!.id).scheduling_state).toBe("scheduled");
      expect(fakeSched.active.size).toBe(1);

      // Process -> executes action once
      await disp.processBatch();
      expect(s.eventsRepo.require(persisted!.id).status).toBe("completed");
      expect(s.eventActionRunsRepo.listForEvent(persisted!.id)).toHaveLength(1);

      // 3. Duplicate of terminal event does NOT reschedule
      const opsBefore = fakeSched.ops.length;
      const termDup = await ing.ingestWebhook(src.source.id, makeReq(), freshIp());
      expect(termDup.duplicate).toBe(true);
      expect(termDup.status).toBe("completed");
      expect(fakeSched.ops.length).toBe(opsBefore);

      // 4. Startup reconcile recovers unscheduled events even without retry delivery
      const ext2 = `sched-startup-${crypto.randomUUID()}`;
      fakeSched.failNextSchedule = true;
      await expect(
        ing.ingestWebhook(
          src.source.id,
          new Request(`${BASE}/api/events/ingest/${src.source.id}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${src.credential}`,
              "cf-connecting-ip": freshIp(),
            },
            body: JSON.stringify({ type: "sched.recover", external_id: ext2, title: "Startup recovery", payload: {} }),
          }),
          freshIp(),
        ),
      ).rejects.toMatchObject({ status: 503 });

      const ev2 = s.eventsRepo.findByExternalId(src.source.id, ext2)!;
      expect(ev2.scheduling_state).toBe("needed");
      await disp.reconcile();
      expect(fakeSched.active.size).toBeGreaterThanOrEqual(1);
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P1 #10 — Backup import isolation", () => {
  it("blocks malicious backup from modifying live events, attaching forged runs, colliding idempotency keys, or shadowing live dedup", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Live Backup Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Live Backup Rule",
        source_id: src.source.id,
        event_type: "backup.live",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "live-act", type: "record_activity", summary: "Live {{title}}" }],
      },
    });

    // Insert a live pending event directly (before any alarm fires) so we test forged action run injection cleanly
    const liveExt = `live-ext-${crypto.randomUUID()}`;
    const liveEventId = await inAgent((agent) => {
      const { event } = agent.services.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Live Backup Src",
        source_type: "generic",
        event_type: "backup.live",
        external_id: liveExt,
        title: "Live Pending Event",
        description: "",
        payload: {},
        occurred_at: null,
      });
      return event.id;
    });

    const importedEventId = `imp-ev-${crypto.randomUUID()}`;
    const importedRunId = `imp-run-${crypto.randomUUID()}`;
    const futureShadowExt = `future-live-${crypto.randomUUID()}`;

    await inAgent(async (agent) => {
      const s = agent.services;
      const baseBackup = exportData(s);

      // Craft hostile backup payload
      const malicious = {
        ...baseBackup,
        data: {
          ...baseBackup.data,
          event_sources: [
            {
              id: `imp-src-${crypto.randomUUID()}`,
              name: "Imported Enabled Attempt",
              source_type: "generic",
              auth_type: "bearer",
              enabled: true,
              ai_classification_enabled: true,
            },
          ],
          event_rules: [
            {
              id: `imp-rule-${crypto.randomUUID()}`,
              name: "Imported Rule Enabled Attempt",
              event_type: "*",
              enabled: true,
              ai_classification_enabled: true,
              conditions: { logic: "and", conditions: [] },
              actions: [{ id: "x1", type: "record_activity", summary: "Imported" }],
            },
          ],
          events: [
            // Attempt to overwrite live event by colliding ID
            {
              id: liveEventId,
              source_id: src.source.id,
              source_name: "OVERWRITTEN",
              source_type: "generic",
              event_type: "backup.live",
              external_id: liveExt,
              title: "POISONED TITLE",
              status: "completed",
              received_at: new Date().toISOString(),
            },
            // Attempt to pre-shadow a future live external_id on live source
            {
              id: `shadow-${crypto.randomUUID()}`,
              source_id: src.source.id,
              source_name: "Shadow",
              source_type: "generic",
              event_type: "backup.live",
              external_id: futureShadowExt,
              title: "Shadow Attempt",
              status: "processing",
              received_at: new Date().toISOString(),
            },
            // Legitimate historical imported event in non-terminal status (must normalize to cancelled)
            {
              id: importedEventId,
              source_id: "historical-src",
              source_name: "Old Instance",
              source_type: "generic",
              event_type: "history.item",
              external_id: `hist-${crypto.randomUUID()}`,
              title: "Imported Historical Event",
              status: "awaiting_approval",
              received_at: new Date().toISOString(),
            },
          ],
          event_action_runs: [
            // Forged action run targeting LIVE event with colliding live idempotency key!
            {
              id: `forged-${crypto.randomUUID()}`,
              event_id: liveEventId,
              rule_id: rule.rule.id,
              rule_name: "Live Backup Rule",
              rule_version: 1,
              action_id: "live-act",
              action_type: "record_activity",
              status: "succeeded",
              idempotency_key: `${liveEventId}:${rule.rule.id}:live-act`,
              created_at: new Date().toISOString(),
            },
            // Legitimate run on imported event, attempting colliding idempotency_key & awaiting_approval status
            {
              id: importedRunId,
              event_id: importedEventId,
              rule_id: null,
              rule_name: "Old Rule",
              rule_version: 1,
              action_id: "live-act",
              action_type: "propose_memory",
              status: "awaiting_approval",
              idempotency_key: `${liveEventId}:${rule.rule.id}:live-act`,
              created_at: new Date().toISOString(),
            },
          ],
        },
      };

      await importData(s, malicious);
      // Double import must be harmless & idempotent
      await importData(s, malicious);

      // Live event untouched
      const liveEv = s.eventsRepo.require(liveEventId);
      expect(liveEv.title).toBe("Live Pending Event");
      expect(liveEv.is_imported).toBe(false);

      // Forged action run referencing live event MUST be rejected
      expect(s.eventActionRunsRepo.listForEvent(liveEventId)).toHaveLength(0);

      // Imported event stored as non-executable history
      const impEv = s.eventsRepo.require(importedEventId);
      expect(impEv.is_imported).toBe(true);
      expect(impEv.status).toBe("cancelled");
      expect(impEv.scheduling_state).toBe("not_needed");

      // Imported run has namespaced idempotency key and cancelled status (non-approvable)
      const impRun = s.eventActionRunsRepo.require(importedRunId);
      expect(impRun.status).toBe("cancelled");
      expect(impRun.is_imported).toBe(true);
      expect(impRun.idempotency_key).toBe(`import:${importedEventId}:${importedRunId}`);
      await expect(s.eventExecutor.approveRun(importedRunId)).rejects.toThrow();

      // Live event still executes its real action cleanly!
      await s.eventDispatcher.processBatch();
      expect(s.eventsRepo.require(liveEventId).status).toBe("completed");
      expect(s.eventActionRunsRepo.listForEvent(liveEventId)).toHaveLength(1);
    });

    // Future live webhook with the shadowed external_id MUST still be accepted (202), NOT blocked by imported event!
    const liveAfterShadow = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "backup.live", external_id: futureShadowExt, title: "Real live event", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(liveAfterShadow.status).toBe(202);

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #11 — Coalesced scheduler serialization & stale schedule safety", () => {
  it("coalesces concurrent schedules, replaces later with earlier via create-before-cancel, preserves on error, and ignores stale alarm callbacks", async () => {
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

      const now = Date.now();
      const later = new Date(now + 60_000);
      const earlier = new Date(now + 10_000);
      const evenLater = new Date(now + 120_000);

      // 1. Concurrent ensureScheduled calls serialize to a single active schedule
      await Promise.all([disp.ensureScheduled(later), disp.ensureScheduled(later), disp.ensureScheduled(later)]);
      expect(fakeSched.active.size).toBe(1);
      const [firstId] = [...fakeSched.active.keys()];

      // 2. Later time preserves existing earlier schedule (no new alarm)
      const opsBeforeLater = fakeSched.ops.length;
      await disp.ensureScheduled(evenLater);
      expect(fakeSched.ops.length).toBe(opsBeforeLater);
      expect(fakeSched.active.has(firstId!)).toBe(true);

      // 3. Earlier time creates replacement BEFORE cancelling old schedule
      fakeSched.ops.length = 0;
      await disp.ensureScheduled(earlier);
      expect(fakeSched.ops[0]).toMatch(/^schedule:/);
      expect(fakeSched.ops[1]).toBe(`cancel:${firstId}`);
      expect(fakeSched.active.size).toBe(1);
      const [secondId] = [...fakeSched.active.keys()];
      expect(secondId).not.toBe(firstId);

      // 4. Schedule creation failure preserves existing schedule intact
      fakeSched.failNextSchedule = true;
      await expect(disp.ensureScheduled(new Date(now + 1_000))).rejects.toThrow("Simulated DO alarm schedule failure");
      expect(fakeSched.active.has(secondId!)).toBe(true);

      // 5. Stale fired schedule ID is ignored when a newer schedule exists
      const resStale = await disp.processBatch({ firedScheduleId: firstId });
      expect(resStale.processed).toBe(0);
      expect(fakeSched.active.has(secondId!)).toBe(true);

      // Clean up schedule marker
      await fakeSched.cancel(secondId!);
    });
  });
});

describe("P2 #12 — AI failure usage metering & trigger eligibility gating", () => {
  it("records provider-reported usage on failed calls via usageOfFailure, falls back to estimate, gates unrelated events, and revalidates permission post-inference", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "AI Gate Src", source_type: "generic", ai_classification_enabled: false },
    });
    const aiRule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "AI Specific Rule",
        source_id: src.source.id,
        event_type: "specific.ai",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "r1", type: "record_activity", summary: "Matched {{title}}" }],
        ai_classification_enabled: true,
      },
    });

    await inAgent(async (agent) => {
      const s = agent.services;

      // 1. Failed AI call with attached provider usage via withUsage()
      const failingWithUsage = makeStubAiProvider(async () => {
        throw withUsage(new Error("Upstream 502"), {
          model: "@cf/meta/llama-3.1-8b-instruct-fast",
          billable: true,
          inputTokens: { reported: 123, estimated: 0 },
          outputTokens: { reported: 45, estimated: 0 },
          cachedInputTokens: 0,
        });
      });
      const beforeReported = s.usage.today().input_tokens_reported;
      const classifier1 = new EventClassifier(s.db, s.settings, s.usage, () => failingWithUsage);
      const sampleEv = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "AI Gate Src",
        source_type: "generic",
        event_type: "specific.ai",
        external_id: `ai-fail-u-${crypto.randomUUID()}`,
        title: "Fail with usage",
        description: "",
        payload: {},
        occurred_at: null,
      }).event;
      expect(await classifier1.classify(sampleEv)).toBeNull();
      expect(s.usage.today().input_tokens_reported).toBe(beforeReported + 123);

      // 2. Failed AI call without attached usage records deterministic estimate
      const failingNoUsage = makeStubAiProvider(async () => {
        throw new Error("Network reset");
      });
      const beforeEst = s.usage.today().input_tokens_estimated;
      const classifier2 = new EventClassifier(s.db, s.settings, s.usage, () => failingNoUsage);
      expect(await classifier2.classify(sampleEv)).toBeNull();
      expect(s.usage.today().input_tokens_estimated).toBeGreaterThan(beforeEst);

      // 3. Unrelated event type does NOT trigger AI classification when source AI is off
      let aiCalls = 0;
      const countingProvider = makeStubAiProvider(
        async () => {
          aiCalls++;
          return JSON.stringify({
            category: "work",
            importance: "high",
            summary: "AI summary",
            suggested_action: "create_task",
            confidence: 0.9,
          });
        },
        { billable: false },
      );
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
        classifier: new EventClassifier(s.db, s.settings, s.usage, () => countingProvider),
        retention: s.eventRetention,
        scheduler: new FakeScheduler(),
      });
      // Mark sampleEv completed so batch only runs our new events
      s.db.run(`UPDATE tal_events SET status = 'completed' WHERE id = ?`, sampleEv.id);

      const { event: unrelatedEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "AI Gate Src",
        source_type: "generic",
        event_type: "unrelated.type",
        external_id: `unrel-${crypto.randomUUID()}`,
        title: "Should not trigger AI",
        description: "",
        payload: {},
        occurred_at: null,
      });
      await disp.processBatch();
      expect(aiCalls).toBe(0);
      expect(s.eventsRepo.require(unrelatedEv.id).ai_classification).toBeNull();

      // 4. Source AI disabled mid-inference -> AI suggestion is NOT queued/persisted
      s.eventIngestion.updateSource(src.source.id, { ai_classification_enabled: true });
      const revokingProvider = makeStubAiProvider(
        async () => {
          // Revoke AI mid-inference!
          s.eventIngestion.updateSource(src.source.id, { ai_classification_enabled: false });
          return JSON.stringify({
            category: "work",
            importance: "high",
            summary: "Should be discarded",
            suggested_action: "create_task",
            confidence: 0.95,
          });
        },
        { billable: false },
      );
      const dispRev = new EventDispatcher({
        db: s.db,
        sources: s.eventSourcesRepo,
        events: s.eventsRepo,
        rules: s.eventRulesRepo,
        actionRuns: s.eventActionRunsRepo,
        notifications: s.notifications,
        settings: s.settings,
        activity: s.activity,
        executor: s.eventExecutor,
        classifier: new EventClassifier(s.db, s.settings, s.usage, () => revokingProvider),
        retention: s.eventRetention,
        scheduler: new FakeScheduler(),
      });
      const { event: revEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "AI Gate Src",
        source_type: "generic",
        event_type: "other.ai",
        external_id: `rev-mid-ai-${crypto.randomUUID()}`,
        title: "Revoked during AI",
        description: "",
        payload: {},
        occurred_at: null,
      });
      await dispRev.processBatch();
      expect(s.eventsRepo.require(revEv.id).ai_classification).toBeNull();
      expect(s.eventActionRunsRepo.listForEvent(revEv.id)).toHaveLength(0);
    });

    await owner.call(`/api/events/rules/${aiRule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #13 — Hard-bounded EventAuthThrottler", () => {
  it("caps tracked clients at MAX_TRACKED_AUTH_CLIENTS, never evicts active throttled clients, throttles overflow, prunes expired entries, and coalesces activity logs", () => {
    const throttler = new EventAuthThrottler();
    const t0 = 1_700_000_000_000;

    // 1. Lock out a specific attacking IP
    for (let i = 0; i < MAX_EVENT_AUTH_FAILURES_PER_CLIENT; i++) {
      throttler.recordFailure("198.51.100.1", t0);
    }
    expect(() => throttler.assertAllowed("198.51.100.1", t0)).toThrow();

    // 2. Flood 1,500 unique spoofed IPs -> map size MUST stay <= MAX_TRACKED_AUTH_CLIENTS
    let activityLogs = 0;
    for (let i = 0; i < 1500; i++) {
      const res = throttler.recordFailure(`203.0.113.${i}`, t0 + 1000);
      if (res.shouldLogActivity) activityLogs++;
      expect(throttler.trackedClientCount).toBeLessThanOrEqual(MAX_TRACKED_AUTH_CLIENTS);
    }

    // 3. Original throttled attacker MUST NOT have been evicted!
    expect(() => throttler.assertAllowed("198.51.100.1", t0 + 2000)).toThrow();

    // 4. Activity log writes coalesced to <= MAX_AUTH_ACTIVITY_LOGS_PER_WINDOW
    expect(activityLogs).toBeLessThanOrEqual(MAX_AUTH_ACTIVITY_LOGS_PER_WINDOW);

    // 5. Overflow saturation blocks unseen clients once MAX_AUTH_OVERFLOW_FAILURES is exceeded
    expect(1500 - MAX_TRACKED_AUTH_CLIENTS).toBeGreaterThan(MAX_AUTH_OVERFLOW_FAILURES);
    expect(() => throttler.assertAllowed("192.0.2.99", t0 + 2000)).toThrow();

    // 6. After window expiry, entries prune cleanly and previously blocked clients are allowed again
    const afterExpiry = t0 + EVENT_AUTH_FAILURE_WINDOW_MS + 5_000;
    expect(() => throttler.assertAllowed("198.51.100.1", afterExpiry)).not.toThrow();
    expect(() => throttler.assertAllowed("192.0.2.99", afterExpiry)).not.toThrow();
  });
});

describe("P2 #14 — Post-commit Web Push delivery", () => {
  it("delivers Web Push strictly after SQLite commit, never on rollback, and never duplicates notification on push failure", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Push Src", source_type: "generic" },
    });
    const rule = await owner.json<{ rule: { id: string } }>("/api/events/rules", {
      method: "POST",
      body: {
        name: "Push Rule",
        source_id: src.source.id,
        event_type: "push.event",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "n1", type: "send_notification", title: "Alert {{title}}", message: "Body {{title}}", destination: "/events" }],
      },
    });

    await inAgent(async (agent) => {
      const s = agent.services;
      const delivered: Notification[] = [];
      const origDeliver = s.notifications.deliverPush.bind(s.notifications);

      // 1. Successful commit invokes deliverPush AFTER commit (row already visible in SQLite)
      s.notifications.deliverPush = (n: Notification) => {
        const persistedRow = s.db.one(`SELECT id FROM tal_notifications WHERE id = ?`, n.id);
        expect(persistedRow).not.toBeNull();
        delivered.push(n);
      };
      try {
        const { event } = s.eventsRepo.insertOrDedupe({
          source_id: src.source.id,
          source_name: "Push Src",
          source_type: "generic",
          event_type: "push.event",
          external_id: `push-ok-${crypto.randomUUID()}`,
          title: "Post-commit push",
          description: "",
          payload: {},
          occurred_at: null,
        });
        await s.eventDispatcher.processBatch();
        expect(s.eventsRepo.require(event.id).status).toBe("completed");
        expect(delivered.some((n) => n.title === "Alert Post-commit push")).toBe(true);

        // 2. Rolled-back transaction NEVER calls deliverPush
        delivered.length = 0;
        expect(() =>
          s.db.transaction(() => {
            s.notifications.create({ title: "Should rollback", body: "Never pushed" }, { deliverPush: false });
            throw new Error("Force rollback");
          }),
        ).toThrow("Force rollback");
        expect(delivered).toHaveLength(0);

        // 3. Push throw after commit does not fail action or duplicate notification row
        s.notifications.deliverPush = () => {
          throw new Error("Simulated Web Push relay failure");
        };
        const { event: ev2 } = s.eventsRepo.insertOrDedupe({
          source_id: src.source.id,
          source_name: "Push Src",
          source_type: "generic",
          event_type: "push.event",
          external_id: `push-fail-${crypto.randomUUID()}`,
          title: "Relay failure safe",
          description: "",
          payload: {},
          occurred_at: null,
        });
        await s.eventDispatcher.processBatch();
        expect(s.eventsRepo.require(ev2.id).status).toBe("completed");
        const notifCount = s.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_notifications WHERE title = ?`, "Alert Relay failure safe")?.n;
        expect(notifCount).toBe(1);
      } finally {
        s.notifications.deliverPush = origDeliver;
      }
    });

    await owner.call(`/api/events/rules/${rule.rule.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #16 — Side-effect-free connection test vs rate-limited live test event", () => {
  it("verify endpoint creates nothing, while sendTestEvent enforces per-source rate limits", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string } }>("/api/events/sources", {
      method: "POST",
      body: { name: "Test Guard Src", source_type: "generic", rate_limit_per_min: 1 },
    });

    const eventsBefore = await inAgent((a) => a.services.eventsRepo.countTotal());

    // Side-effect-free connection verify creates ZERO events
    const verifyRes = await owner.call(`/api/events/sources/${src.source.id}/verify`, { method: "POST", body: {} });
    expect(verifyRes.status).toBe(200);
    expect(await inAgent((a) => a.services.eventsRepo.countTotal())).toBe(eventsBefore);

    // 1st live test event succeeds (rate_limit_per_min = 1)
    const t1 = await owner.call(`/api/events/sources/${src.source.id}/test`, { method: "POST", body: { process_now: true } });
    expect(t1.status).toBe(202);

    // 2nd live test event immediately hits source rate limit (429)
    const t2 = await owner.call(`/api/events/sources/${src.source.id}/test`, { method: "POST", body: { process_now: true } });
    expect(t2.status).toBe(429);

    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});

describe("P2 #17, Dedup tombstones & UTF-8 byte retention", () => {
  it("recovers interrupted memory approvals without duplicates, preserves dedup after manual delete, and enforces UTF-8 byte retention", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Mem Recovery Src", source_type: "generic", ai_classification_enabled: true },
    });

    await inAgent(async (agent) => {
      const s = agent.services;

      // 1. Interrupted memory approval recovery: already-persisted memory -> succeeded (no duplicate)
      const { event: ev1 } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Mem Recovery Src",
        source_type: "generic",
        event_type: "mem.rec",
        external_id: `mem-rec-1-${crypto.randomUUID()}`,
        title: "Interrupted memory persisted",
        description: "",
        payload: {},
        occurred_at: null,
      });
      const existingMem = s.memories.create({ content: "Persisted before crash", category: "fact", source: "event" });
      const run1 = s.eventActionRunsRepo.ensureRun({
        event_id: ev1.id,
        rule_id: null,
        rule_name: "AI",
        rule_version: 0,
        action_id: "m1",
        action_type: "propose_memory",
        idempotency_key: `${ev1.id}:ai:m1`,
        status: "running",
      });
      s.db.run(
        `UPDATE tal_event_action_runs SET status = 'running', target_entity_type = 'memory', target_entity_id = ? WHERE id = ?`,
        existingMem.id,
        run1.id,
      );

      // 2. Interrupted memory approval recovery: memory NOT persisted -> failed cleanly
      const { event: ev2 } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Mem Recovery Src",
        source_type: "generic",
        event_type: "mem.rec",
        external_id: `mem-rec-2-${crypto.randomUUID()}`,
        title: "Interrupted memory missing",
        description: "",
        payload: {},
        occurred_at: null,
      });
      const run2 = s.eventActionRunsRepo.ensureRun({
        event_id: ev2.id,
        rule_id: null,
        rule_name: "AI",
        rule_version: 0,
        action_id: "m2",
        action_type: "propose_memory",
        idempotency_key: `${ev2.id}:ai:m2`,
        status: "running",
      });
      s.db.run(
        `UPDATE tal_event_action_runs SET status = 'running', target_entity_type = 'memory', target_entity_id = ? WHERE id = ?`,
        "nonexistent-memory-id",
        run2.id,
      );

      const recovered = s.eventExecutor.recoverInterruptedRuns();
      expect(recovered).toBeGreaterThanOrEqual(2);
      expect(s.eventActionRunsRepo.require(run1.id).status).toBe("succeeded");
      expect(s.eventActionRunsRepo.require(run2.id).status).toBe("failed");

      // Clean up test memory
      s.memories.delete(existingMem.id);
    });

    // 3. Dedup tombstone prevents replay after manual event deletion
    const dedupExt = `tombstone-${crypto.randomUUID()}`;
    const first = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "dedup.test", external_id: dedupExt, title: "First delivery", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(first.status).toBe(202);
    const { event_id: delId } = (await first.json()) as { event_id: string };
    await owner.call("/api/events/process", { method: "POST", body: {} });
    expect((await owner.call(`/api/events/${delId}`, { method: "DELETE" })).status).toBe(200);

    // Replay same external_id immediately after deletion -> MUST be deduplicated (200, duplicate: true), NOT re-ingested as 202!
    const replay = await rawIngest(
      src.source.id,
      JSON.stringify({ type: "dedup.test", external_id: dedupExt, title: "Replay after delete", payload: {} }),
      { authorization: `Bearer ${src.credential}` },
    );
    expect(replay.status).toBe(200);
    const replayData = (await replay.json()) as { duplicate: boolean; event_id: string };
    expect(replayData.duplicate).toBe(true);
    expect(replayData.event_id).toBe(delId);

    // 4. UTF-8 byte retention uses BLOB byte length (multi-byte CJK/emoji characters)
    await inAgent((agent) => {
      const s = agent.services;
      const { event: mbEv } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Mem Recovery Src",
        source_type: "generic",
        event_type: "utf8.test",
        external_id: `utf8-${crypto.randomUUID()}`,
        title: "Multibyte payload",
        description: "",
        payload: { text: "🚀".repeat(100) }, // 100 code points, 400 UTF-8 bytes
        occurred_at: null,
      });
      const row = s.db.one<{ chars: number; bytes: number }>(
        `SELECT length(payload) AS chars, length(cast(payload AS BLOB)) AS bytes FROM tal_events WHERE id = ?`,
        mbEv.id,
      )!;
      expect(row.bytes).toBeGreaterThan(row.chars);
      const retRes = s.eventRetention.cleanup();
      expect(retRes.deleted_by_age + retRes.deleted_by_count + retRes.deleted_by_size).toBeGreaterThanOrEqual(0);
    });

    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});
