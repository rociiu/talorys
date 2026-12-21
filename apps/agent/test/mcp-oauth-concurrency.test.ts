import { beforeEach, describe, expect, it } from "vitest";
import { BASE, inAgent, loggedIn, readSse } from "./helpers";
import { createIssueTool, type McpFixture, mcpFixture, searchTool } from "./mcp-fixture";
import { ALL_TOOLS, runApprovedAction, ToolExecutor } from "../src/tools";
import { StaleOAuthError } from "../src/mcp/oauth";
import type { McpService } from "../src/mcp/service";

const URL_ = "https://mcp.example.com/mcp";

interface Barrier {
  entered: Promise<void>;
  release: () => void;
  fail: (err: unknown) => void;
  wait: () => Promise<void>;
}

function createBarrier(): Barrier {
  let enterResolve!: () => void;
  let releaseResolve!: () => void;
  let releaseReject!: (err: unknown) => void;
  const entered = new Promise<void>((resolve) => {
    enterResolve = resolve;
  });
  const gate = new Promise<void>((resolve, reject) => {
    releaseResolve = resolve;
    releaseReject = reject;
  });
  return {
    entered,
    release: () => releaseResolve(),
    fail: (err) => releaseReject(err),
    wait: async () => {
      enterResolve();
      await gate;
    },
  };
}

/** Wraps `mcp.credentials.encrypt` to pause the first matching plaintext behind a barrier. */
function interceptEncrypt(
  mcp: McpService,
  predicate: (plaintext: string) => boolean,
  barrier: Barrier,
): () => void {
  const original = mcp.credentials.encrypt.bind(mcp.credentials);
  let armed = true;
  mcp.credentials.encrypt = async (serverId: string, plaintext: string) => {
    const encrypted = await original(serverId, plaintext);
    if (armed && predicate(plaintext)) {
      armed = false;
      await barrier.wait();
    }
    return encrypted;
  };
  return () => {
    mcp.credentials.encrypt = original;
  };
}

beforeEach(async () => {
  await inAgent(async (a) => {
    for (const server of a.services.mcp.repo.list()) await a.services.mcp.remove(server.id);
  });
});

async function signedInOAuth(f: McpFixture) {
  await inAgent((a) => {
    a.services.mcp.network = f.network;
  });
  const c = await loggedIn();
  const created = await c.json("/api/mcp/servers", {
    method: "POST",
    body: { name: "Docs", url: URL_, auth_type: "oauth" },
  });
  const { code, state } = f.oauth!.approve(created.server.authorize_url);
  const finished = await c.json("/api/mcp/oauth/callback", { method: "POST", body: { code, state } });
  expect(finished.server.status).toBe("connected");
  return { c, server: finished.server };
}

describe("P1: OAuth CAS, callback atomicity, and session lifecycle concurrency", () => {
  it("rejects a paused Account A token refresh after Account B reauthorizes and keeps Account B credentials intact", async () => {
    const f = mcpFixture({ tools: [createIssueTool, searchTool], oauth: true });
    const { c, server } = await signedInOAuth(f);
    await c.json(`/api/mcp/servers/${server.id}/tools/mcp_docs_create_issue`, { method: "PATCH", body: { enabled: true, policy: "approve" } });
    await c.json(`/api/mcp/servers/${server.id}/tools/mcp_docs_search_docs`, { method: "PATCH", body: { enabled: true, policy: "auto" } });

    // Propose an approval under Account A.
    const events = await readSse(await c.call("/api/chat", { method: "POST", body: { message: 'call mcp_docs_create_issue {"title":"Account A issue"}' } }));
    const approvalA = events.find((e) => e.type === "done").message.tools[0].approval;
    expect(approvalA.status).toBe("pending");

    // Expire Account A's access token so the next auto call triggers a token refresh (producing at-2).
    f.oauth!.validTokens.clear();

    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const barrier = createBarrier();
      const restore = interceptEncrypt(mcp, (plain) => plain.includes('"at-2"'), barrier);

      // 1. Start Account A token refresh via auto tool call and wait until it pauses right before CAS commit.
      const executorA = new ToolExecutor(mcp.chatTools(), { services: a.services, mode: "chat", timezone: "UTC" }, { maxToolCalls: 4 });
      const refreshCall = executorA.execute("mcp_docs_search_docs", { query: "refresh-race" }).catch((err) => err);
      await barrier.entered;

      // 2. While Account A refresh is paused, owner completes reauthorization under Account B (issuing at-3).
      const reauth = await mcp.reauthorize(server.id, BASE);
      expect(reauth.authorize_url).toBeTruthy();
      const grantB = f.oauth!.approve(reauth.authorize_url!);
      const connectedB = await mcp.finishOAuth(grantB);
      expect(connectedB.status).toBe("connected");
      const rowB = mcp.repo.get(server.id)!;
      const credB = rowB.credential!;
      const genB = rowB.auth_generation;
      const decryptedB = await mcp.credentials.decrypt(server.id, credB);
      expect(decryptedB).toContain('"at-3"');

      // 3. Resume paused Account A credential write: stale CAS write must be rejected.
      restore();
      barrier.release();
      const err = await refreshCall;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/permissions or configuration changed|authentication/i);

      // 4. Account B's credential, generation, and status remain completely unchanged.
      const after = mcp.repo.get(server.id)!;
      expect(after.credential).toBe(credB);
      expect(after.auth_generation).toBe(genB);
      expect(after.status).toBe("connected");
      const decryptedAfter = await mcp.credentials.decrypt(server.id, after.credential!);
      expect(decryptedAfter).toContain('"at-3"');
      expect(decryptedAfter).not.toContain('"at-2"');

      // 5. Account A's approval cannot execute under Account B.
      const approved = await runApprovedAction([...ALL_TOOLS, ...mcp.chatTools()], { services: a.services, timezone: "UTC", mode: "chat" }, approvalA.id);
      expect(approved.status).toBe("failed");
      expect(f.calls.filter((call) => call.name === "create_issue")).toEqual([]);
    });
  });

  it("consumes OAuth callback state atomically so two concurrent callbacks with the same state cannot both succeed", async () => {
    const f = mcpFixture({ tools: [searchTool], oauth: true });
    await inAgent((a) => {
      a.services.mcp.network = f.network;
    });
    const c = await loggedIn();
    const created = await c.json("/api/mcp/servers", { method: "POST", body: { name: "Docs", url: URL_, auth_type: "oauth" } });
    const { code, state } = f.oauth!.approve(created.server.authorize_url);

    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const barrier = createBarrier();
      const restore = interceptEncrypt(mcp, (plain) => plain.includes("active_attempt_id"), barrier);

      const first = mcp.finishOAuth({ code, state }).then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await barrier.entered;

      // Second callback arrives with the exact same state while first is mid-encryption.
      const second = mcp.finishOAuth({ code, state }).then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      restore();
      barrier.release();

      const [r1, r2] = await Promise.all([first, second]);
      expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
      const failed = r1.ok ? r2 : r1;
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect((failed.err as Error).message).toMatch(/expired or was already used/i);
      expect(f.oauth!.tokenRequests.filter((t) => t.get("grant_type") === "authorization_code")).toHaveLength(1);
    });
  });

  it("prevents a superseded OAuth callback from overwriting credentials or status of a newer authorization attempt", async () => {
    const f = mcpFixture({ tools: [searchTool], oauth: true });
    await inAgent((a) => {
      a.services.mcp.network = f.network;
    });
    const c = await loggedIn();
    const created = await c.json("/api/mcp/servers", { method: "POST", body: { name: "Docs", url: URL_, auth_type: "oauth" } });
    const grant1 = f.oauth!.approve(created.server.authorize_url);

    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const tokenBarrier = createBarrier();
      const baseFetch = f.network.fetch;
      let holdFirstToken = true;
      mcp.network = {
        ...f.network,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          if (holdFirstToken && new URL(req.url).pathname === "/token") {
            holdFirstToken = false;
            await tokenBarrier.wait();
          }
          return baseFetch(req);
        }) as typeof fetch,
      };

      // Attempt 1 consumes state and pauses during HTTP /token exchange.
      const cb1 = mcp.finishOAuth(grant1).then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await tokenBarrier.entered;

      // Owner starts Attempt 2 (superseding Attempt 1) and completes it.
      const attempt2 = await mcp.connect(created.server.id, BASE);
      expect(attempt2.authorize_url).toBeTruthy();
      const grant2 = f.oauth!.approve(attempt2.authorize_url!);
      const connected2 = await mcp.finishOAuth(grant2);
      expect(connected2.status).toBe("connected");
      const row2 = mcp.repo.get(created.server.id)!;

      // Release Attempt 1's delayed token response: must fail as superseded without touching Attempt 2.
      tokenBarrier.release();
      const res1 = await cb1;
      expect(res1.ok).toBe(false);
      const after = mcp.repo.get(created.server.id)!;
      expect(after.credential).toBe(row2.credential);
      expect(after.auth_generation).toBe(row2.auth_generation);
      expect(after.status).toBe("connected");
    });
  });

  it("rejects stale OAuth provider reads after reauthorization and preserves concurrent same-generation updates", async () => {
    const f = mcpFixture({ tools: [searchTool], oauth: true });
    const { server } = await signedInOAuth(f);

    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const internals = mcp as unknown as {
        createOAuthStore(
          id: string,
          gen: number,
          opts: { allowGenerationAdvance: boolean },
        ): { load(): Promise<Record<string, unknown>>; save(patch: Record<string, unknown>, opts?: { bumpAuthGeneration?: boolean }): Promise<void> };
      };
      const row = mcp.repo.get(server.id)!;

      // 1. Concurrent updates within the same generation: CAS retries and preserves BOTH patches (zero lost updates).
      const store1 = internals.createOAuthStore(server.id, row.auth_generation, { allowGenerationAdvance: false });
      const store2 = internals.createOAuthStore(server.id, row.auth_generation, { allowGenerationAdvance: false });
      const barrier = createBarrier();
      const restore = interceptEncrypt(
        mcp,
        (plain) => (JSON.parse(plain) as { redirect_url?: string }).redirect_url === "https://redirect-1.example",
        barrier,
      );

      const write1 = store1.save({ redirect_url: "https://redirect-1.example" });
      await barrier.entered;
      restore();
      await store2.save({ verifier: "concurrent-verifier" });
      barrier.release();
      await write1;

      const merged = await store2.load();
      expect(merged.redirect_url).toBe("https://redirect-1.example");
      expect(merged.verifier).toBe("concurrent-verifier");
      expect(mcp.repo.get(server.id)!.auth_generation).toBe(row.auth_generation);

      // 2. After reauthorization bumps generation, stale provider from old generation cannot read or write.
      const reauth = await mcp.reauthorize(server.id, BASE);
      const grantB = f.oauth!.approve(reauth.authorize_url!);
      await mcp.finishOAuth(grantB);
      await expect(store1.load()).rejects.toBeInstanceOf(StaleOAuthError);
      await expect(store1.save({ verifier: "stale-write" })).rejects.toBeInstanceOf(StaleOAuthError);
    });
  });

  it("rejects in-flight OAuth credential writes when credentials are invalidated, server is deleted, or auth_type changes during encryption", async () => {
    // A. Credential invalidation during encryption.
    const f1 = mcpFixture({ tools: [searchTool], oauth: true });
    const { server: s1 } = await signedInOAuth(f1);
    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const internals = mcp as unknown as {
        createOAuthStore(id: string, gen: number, opts: { allowGenerationAdvance: boolean }): { save(patch: Record<string, unknown>, opts?: { bumpAuthGeneration?: boolean }): Promise<void> };
      };
      const gen = mcp.repo.get(s1.id)!.auth_generation;
      const staleStore = internals.createOAuthStore(s1.id, gen, { allowGenerationAdvance: false });
      const barrier = createBarrier();
      const restore = interceptEncrypt(mcp, (p) => p.includes("stale-at"), barrier);

      const pendingWrite = staleStore.save({ tokens: { access_token: "stale-at", token_type: "Bearer" } });
      await barrier.entered;
      restore();
      await mcp.reauthorize(s1.id, BASE);
      const afterReauthCred = mcp.repo.get(s1.id)!.credential;
      barrier.release();

      await expect(pendingWrite).rejects.toBeInstanceOf(StaleOAuthError);
      expect(mcp.repo.get(s1.id)!.credential).toBe(afterReauthCred);
    });

    // B. Server deletion during encryption.
    const f2 = mcpFixture({ tools: [searchTool], oauth: true });
    const { server: s2 } = await signedInOAuth(f2);
    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const internals = mcp as unknown as {
        createOAuthStore(id: string, gen: number, opts: { allowGenerationAdvance: boolean }): { save(patch: Record<string, unknown>): Promise<void> };
      };
      const gen = mcp.repo.get(s2.id)!.auth_generation;
      const store = internals.createOAuthStore(s2.id, gen, { allowGenerationAdvance: false });
      const barrier = createBarrier();
      const restore = interceptEncrypt(mcp, (p) => p.includes("deleted-at"), barrier);

      const pendingWrite = store.save({ tokens: { access_token: "deleted-at", token_type: "Bearer" } });
      await barrier.entered;
      restore();
      await mcp.remove(s2.id);
      barrier.release();

      await expect(pendingWrite).rejects.toBeInstanceOf(StaleOAuthError);
      expect(mcp.repo.get(s2.id)).toBeNull();
    });

    // C. Auth type change (oauth -> bearer) during token refresh encryption.
    const f3 = mcpFixture({ tools: [searchTool], oauth: true });
    const { server: s3 } = await signedInOAuth(f3);
    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      const internals = mcp as unknown as {
        createOAuthStore(id: string, gen: number, opts: { allowGenerationAdvance: boolean }): { save(patch: Record<string, unknown>): Promise<void> };
      };
      const gen = mcp.repo.get(s3.id)!.auth_generation;
      const store = internals.createOAuthStore(s3.id, gen, { allowGenerationAdvance: false });
      const barrier = createBarrier();
      const restore = interceptEncrypt(mcp, (p) => p.includes("swapped-at"), barrier);

      const pendingWrite = store.save({ tokens: { access_token: "swapped-at", token_type: "Bearer" } });
      await barrier.entered;
      restore();
      f3.oauth = null;
      f3.token = "new-bearer-secret";
      await mcp.update(s3.id, { auth_type: "bearer", token: "new-bearer-secret" });
      const bearerRow = mcp.repo.get(s3.id)!;
      barrier.release();

      await expect(pendingWrite).rejects.toBeInstanceOf(StaleOAuthError);
      const after = mcp.repo.get(s3.id)!;
      expect(after.auth_type).toBe("bearer");
      expect(after.credential).toBe(bearerRow.credential);
      expect(await mcp.credentials.decrypt(s3.id, after.credential!)).toBe("new-bearer-secret");
    });
  });

  it("prevents stale session establishment from replacing or closing a newer valid session", async () => {
    const f = mcpFixture({ tools: [searchTool], oauth: true });
    const { c, server } = await signedInOAuth(f);
    await c.json(`/api/mcp/servers/${server.id}/tools/mcp_docs_search_docs`, { method: "PATCH", body: { enabled: true, policy: "auto" } });

    await inAgent(async (a) => {
      const mcp = a.services.mcp;
      // Close cached session so next call must open a fresh session.
      await mcp.disconnect(server.id);
      await mcp.connect(server.id, BASE);
      const sessions = (mcp as unknown as { sessions: { close(id: string): Promise<void> } }).sessions;
      await sessions.close(server.id);

      const initBarrier = createBarrier();
      const baseFetch = f.network.fetch;
      let holdInit = true;
      mcp.network = {
        ...f.network,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          const cloned = req.clone();
          const text = req.method === "POST" ? await cloned.text() : "";
          if (holdInit && text.includes('"method":"initialize"')) {
            holdInit = false;
            await initBarrier.wait();
          }
          return baseFetch(req);
        }) as typeof fetch,
      };

      // 1. Start Account A session establishment and pause inside `initialize`.
      const execA = new ToolExecutor(mcp.chatTools(), { services: a.services, mode: "chat", timezone: "UTC" }, { maxToolCalls: 4 });
      const callA = execA.execute("mcp_docs_search_docs", { query: "stale-session" }).catch((err) => err);
      await initBarrier.entered;

      // 2. Reauthorize under Account B and open a valid Account B session.
      const reauth = await mcp.reauthorize(server.id, BASE);
      const grantB = f.oauth!.approve(reauth.authorize_url!);
      const connectedB = await mcp.finishOAuth(grantB);
      expect(connectedB.status).toBe("connected");
      // 3. Release Account A's paused session establishment: must fail and MUST NOT close/replace Account B's session.
      initBarrier.release();
      const errA = await callA;
      expect(errA).toBeInstanceOf(Error);
      expect((errA as Error).message).toMatch(/permissions or configuration changed/i);

      // 4. Subsequent Account B call reuses Account B's intact cached session (no extra `initialize`).
      const initCountBeforeB = f.requests.filter((r) => r.rpc === "initialize").length;
      const execB = new ToolExecutor(mcp.chatTools(), { services: a.services, mode: "chat", timezone: "UTC" }, { maxToolCalls: 4 });
      const resB = await execB.execute("mcp_docs_search_docs", { query: "valid-account-b" });
      expect(JSON.stringify(resB)).toContain("Found 2 pages about valid-account-b");
      expect(f.requests.filter((r) => r.rpc === "initialize").length).toBe(initCountBeforeB);
      expect(f.calls).toEqual([{ name: "search_docs", args: { query: "valid-account-b" } }]);
    });
  });
});
