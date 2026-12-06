import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { BASE, bearer, freshIp, inAgent, loggedIn } from "./helpers";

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

describe("Event ingestion security regressions", () => {
  it("enforces strict auth boundaries: missing, invalid, cross-source, rotated, revoked, disabled, and API isolation", async () => {
    const owner = await loggedIn();

    const srcA = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Source A", source_type: "generic" },
    });
    const srcB = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Source B", source_type: "generic" },
    });

    const validBody = JSON.stringify({
      type: "test.sec",
      external_id: `sec-${crypto.randomUUID()}`,
      title: "Security check",
      payload: {},
    });

    // Missing credentials -> 401
    expect((await rawIngest(srcA.source.id, validBody)).status).toBe(401);

    // Invalid credentials & unknown source ID produce identical 401 error body (no enumeration)
    const badCred = await rawIngest(srcA.source.id, validBody, { authorization: "Bearer tev_wrongtoken" });
    const unknownSrc = await rawIngest("non-existent-source-id", validBody, { authorization: "Bearer tev_wrongtoken" });
    expect(badCred.status).toBe(401);
    expect(unknownSrc.status).toBe(401);
    expect(await badCred.text()).toBe(await unknownSrc.text());

    // Cross-source credential misuse (A's token on B's URL) -> 401
    expect((await rawIngest(srcB.source.id, validBody, { authorization: `Bearer ${srcA.credential}` })).status).toBe(401);

    // Event token MUST NOT access ordinary Talorys APIs or event admin routes
    const evClient = bearer(srcA.credential);
    for (const path of ["/api/tasks", "/api/notes", "/api/memories", "/api/settings", "/api/events", "/api/events/sources", "/api/events/rules"]) {
      const res = await evClient.call(path);
      expect(res.status, `Event token unexpectedly accessed ${path}`).toBe(401);
    }

    // Personal access token (tal_...) MUST NOT access webhook ingest or event management routes
    await owner.call("/api/remote/status", { method: "PATCH", body: { enabled: true } });
    const pat = await owner.json<{ token: { token: string; id: string } }>("/api/remote/tokens", {
      method: "POST",
      body: { name: `pat-${crypto.randomUUID().slice(0, 6)}`, scope: "write" },
    });
    expect((await rawIngest(srcA.source.id, validBody, { authorization: `Bearer ${pat.token.token}` })).status).toBe(401);
    expect((await bearer(pat.token.token).call("/api/events/sources")).status).toBe(403);
    expect((await bearer(pat.token.token).call("/api/events")).status).toBe(403);
    await owner.call(`/api/remote/tokens/${pat.token.id}`, { method: "DELETE" });

    // Rotated credential invalidates old token immediately
    const rotated = await owner.json<{ credential: string }>(`/api/events/sources/${srcA.source.id}/rotate`, { method: "POST", body: {} });
    expect((await rawIngest(srcA.source.id, validBody, { authorization: `Bearer ${srcA.credential}` })).status).toBe(401);
    expect((await rawIngest(srcA.source.id, validBody, { authorization: `Bearer ${rotated.credential}` })).status).toBe(202);

    // Disabled source rejects new deliveries immediately
    await owner.call(`/api/events/sources/${srcA.source.id}`, { method: "PATCH", body: { enabled: false } });
    const nextBody = JSON.stringify({ type: "test.sec", external_id: `sec-${crypto.randomUUID()}`, title: "After disable", payload: {} });
    expect((await rawIngest(srcA.source.id, nextBody, { authorization: `Bearer ${rotated.credential}` })).status).toBe(403);

    // Credentials never appear in source list API
    const listRes = await owner.call("/api/events/sources");
    const listText = await listRes.text();
    expect(listText).not.toContain(rotated.credential);
    expect(listText).not.toContain(srcB.credential);

    // Deleting source revokes credentials immediately
    await owner.call(`/api/events/sources/${srcA.source.id}`, { method: "DELETE" });
    await owner.call(`/api/events/sources/${srcB.source.id}`, { method: "DELETE" });
    expect((await rawIngest(srcA.source.id, nextBody, { authorization: `Bearer ${rotated.credential}` })).status).toBe(401);
  });

  it("rejects invalid, missing, malformed, and body-tampered GitHub webhook signatures", async () => {
    const owner = await loggedIn();
    const gh = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "GitHub Sec", source_type: "github" },
    });

    const body = JSON.stringify({ action: "opened", repository: { full_name: "rociiu/talorys" } });
    const validSig = await signGithub(gh.credential, body);

    // Missing signature -> 401
    expect((await rawIngest(gh.source.id, body, { "x-github-event": "issues", "x-github-delivery": "d1" })).status).toBe(401);
    // Malformed signature -> 401
    expect((await rawIngest(gh.source.id, body, { "x-hub-signature-256": "md5=1234", "x-github-event": "issues", "x-github-delivery": "d2" })).status).toBe(401);
    // Modified signed body -> 401
    const tampered = JSON.stringify({ action: "opened", repository: { full_name: "evil/repo" } });
    expect((await rawIngest(gh.source.id, tampered, { "x-hub-signature-256": validSig, "x-github-event": "issues", "x-github-delivery": "d3" })).status).toBe(401);

    await owner.call(`/api/events/sources/${gh.source.id}`, { method: "DELETE" });
  });

  it("blocks malicious payloads, prototype pollution, impossible dates, and redacts sensitive fields", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Payload Sec", source_type: "generic" },
    });
    const auth = { authorization: `Bearer ${src.credential}` };

    // Oversized body (> 32 KiB) -> 400
    const oversized = JSON.stringify({ type: "test.big", external_id: "big-1", title: "Big", payload: { blob: "A".repeat(40_000) } });
    expect((await rawIngest(src.source.id, oversized, auth)).status).toBe(400);

    // Invalid JSON -> 400
    expect((await rawIngest(src.source.id, "{not-valid-json", auth)).status).toBe(400);

    // Excessive nesting (> 8) -> 400
    let nested: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 10; i++) nested = { child: nested };
    expect(
      (await rawIngest(src.source.id, JSON.stringify({ type: "test.deep", external_id: "d1", title: "Deep", payload: nested }), auth)).status,
    ).toBe(400);

    // Impossible date -> 400
    expect(
      (
        await rawIngest(
          src.source.id,
          JSON.stringify({ type: "test.date", external_id: "dt1", title: "Bad date", occurred_at: "2026-02-30T10:00:00Z", payload: {} }),
          auth,
        )
      ).status,
    ).toBe(400);

    // Prototype pollution keys stripped & sensitive keys redacted
    const dirtyJson = `{"type":"test.clean","external_id":"cl-${crypto.randomUUID()}","title":"<script>alert(1)</script>","payload":{"__proto__":{"pwned":true},"api_key":"sk-live-secret","password":"hunter2","safe":"ok"}}`;
    const res = await rawIngest(src.source.id, dirtyJson, auth);
    expect(res.status).toBe(202);
    const { event_id } = (await res.json()) as { event_id: string };
    const detail = await owner.json<{ event: { payload: Record<string, unknown> } }>(`/api/events/${event_id}`);
    expect(detail.event.payload.safe).toBe("ok");
    expect(detail.event.payload.api_key).toBe("[REDACTED]");
    expect(detail.event.payload.password).toBe("[REDACTED]");
    expect(({} as Record<string, unknown>).pwned).toBeUndefined();

    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });

  it("enforces per-source rate limits with 429 and Retry-After and stops execution if rule changes before retry", async () => {
    const owner = await loggedIn();
    const src = await owner.json<{ source: { id: string }; credential: string }>("/api/events/sources", {
      method: "POST",
      body: { name: "Rate Limited", source_type: "generic", rate_limit_per_min: 2 },
    });
    const auth = { authorization: `Bearer ${src.credential}` };

    const send = (n: number) =>
      rawIngest(
        src.source.id,
        JSON.stringify({ type: "test.rate", external_id: `rl-${crypto.randomUUID()}-${n}`, title: `Event ${n}`, payload: {} }),
        auth,
      );

    expect((await send(1)).status).toBe(202);
    expect((await send(2)).status).toBe(202);
    const limited = await send(3);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Verify rule version check prevents stale rule actions from executing
    await inAgent(async (agent) => {
      const s = agent.services;
      const rule = s.eventRulesRepo.create({
        name: "Version Check Rule",
        description: "",
        enabled: true,
        source_id: src.source.id,
        source_type: "generic",
        event_type: "test.ver",
        conditions: { logic: "and", conditions: [] },
        actions: [{ id: "v1", type: "create_task", title: "Stale task", description: "", priority: "low", due_preset: "none" }],
        ai_classification_enabled: false,
        priority: 100,
      });
      const { event } = s.eventsRepo.insertOrDedupe({
        source_id: src.source.id,
        source_name: "Rate Limited",
        source_type: "generic",
        event_type: "test.ver",
        external_id: `ver-${crypto.randomUUID()}`,
        title: "Version check",
        description: "",
        payload: {},
        occurred_at: null,
      });
      // Persist execution plan at rule v1 before editing
      const sourceRow = s.eventSourcesRepo.getRow(src.source.id)!;
      const planned = s.eventActionRunsRepo.ensureRun({
        event_id: event.id,
        rule_id: rule.id,
        rule_name: rule.name,
        rule_version: rule.version,
        action_id: rule.actions[0]!.id,
        action_type: rule.actions[0]!.type,
        action_config: rule.actions[0]!,
        source_auth_revision: sourceRow.authorization_revision,
        idempotency_key: `${event.id}:${rule.id}:${rule.actions[0]!.id}`,
      });
      // Materially edit rule -> bumps version from 1 to 2
      const updated = s.eventRulesRepo.update(rule.id, {
        actions: [{ id: "v2", type: "record_activity", summary: "New action" }],
      });
      expect(updated.version).toBe(2);
      // Attempting to execute stale v1 planned run must cancel rather than create a task
      const outcome = s.eventExecutor.executePlannedRun(event, planned);
      expect(outcome.run.status).toBe("cancelled");
      s.eventRulesRepo.delete(rule.id);
    });

    await owner.call(`/api/events/sources/${src.source.id}`, { method: "DELETE" });
  });
});
