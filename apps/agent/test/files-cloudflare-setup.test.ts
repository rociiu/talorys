import { describe, expect, it } from "vitest";
import { beginSetup, finishSetup, setupTarget, startSchema } from "../src/files/cloudflare-setup";
import type { Env } from "../src/env";
import { BASE, client, loggedIn } from "./helpers";

const account = "a".repeat(32);
const target = setupTarget({ TALORYS_INSTALLATION_ID: "alpha123", TALORYS_ACCOUNT_ID: account } as Env, BASE)!;
const input = { client_id: "private-client", accept_billing: true } as const;
const start = async (values = new Map<string, unknown>()) => {
  const store = {
    setJson: (key: string, value: unknown) => values.set(key, value),
    getJson: <T>(key: string) => (values.get(key) ?? null) as T | null,
    delete: (key: string) => values.delete(key),
  };
  const params = new URL((await beginSetup(store, target, "owner", input)).url).searchParams;
  const callback = { code: "one-time-code", state: params.get("state")! };
  return { values, store, params, callback };
};

function provider(redirect = target.redirect) {
  const bindings = [
    { name: "TALORYS_INSTALLATION_ID", type: "plain_text", text: target.installation },
    { name: "TalorysAgent", type: "durable_object_namespace" },
    { name: "SESSION_SECRET", type: "secret_text" },
    { name: "AI", type: "ai" },
  ];
  const cf = {
    bindings, bucket: false, failPatch: false, denied: false, creates: 0, revoked: 0, exchanges: 0,
    verifier: "", patches: [] as { bindings: unknown[] }[],
  };
  const request: typeof fetch = async (url, init) => {
    const path = String(url);
    expect(init?.redirect).toBe("error");
    if (path === "https://dash.cloudflare.com/oauth2/token") {
      cf.exchanges++;
      const body = init?.body as URLSearchParams;
      expect(body.get("client_secret")).toBeNull();
      expect(body.get("redirect_uri")).toBe(redirect);
      cf.verifier = body.get("code_verifier")!;
      return Response.json({ access_token: "ephemeral-access" });
    }
    if (path === "https://dash.cloudflare.com/oauth2/revoke") {
      cf.revoked++;
      return new Response(null);
    }
    const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ephemeral-access");
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (cf.denied) return Response.json({ errors: [{ message: "ephemeral-access" }] }, { status: 403 });
    if (path === base + "/workers/scripts/talorys-alpha123-agent/settings") {
      if (init?.method !== "PATCH") return ok({ bindings });
      cf.patches.push(JSON.parse(String((init.body as FormData).get("settings"))));
      return cf.failPatch ? Response.json({ success: false }, { status: 500 }) : ok({});
    }
    const bucket = { name: target.bucket, creation_date: "2026-05-02T00:00:00Z" };
    if (path === base + "/r2/buckets/" + target.bucket) {
      return cf.bucket ? ok(bucket) : Response.json({ errors: [{ code: 10006 }] }, { status: 404 });
    }
    expect(path).toBe(base + "/r2/buckets");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ name: target.bucket, storageClass: "Standard" });
    cf.creates++;
    cf.bucket = true;
    return ok(bucket);
  };
  return { cf, request };
}

describe("Files Cloudflare authorization", () => {
  it("requires an owner session, CSRF protection, HTTPS, installation identity and explicit billing consent", async () => {
    expect((await client().call("/api/files/setup")).status).toBe(401);
    const owner = await loggedIn();
    expect((await owner.call("/api/files/setup/start", { method: "POST", body: input, headers: { origin: "https://other.invalid" } })).status).toBe(403);
    expect(setupTarget({} as Env, BASE)).toBeNull();
    expect(setupTarget({ TALORYS_INSTALLATION_ID: "alpha123" } as Env, "http://example.org")).toBeNull();
    expect(startSchema.safeParse({ ...input, accept_billing: false }).success).toBe(false);
    expect(startSchema.safeParse({ ...input, redirect_uri: "https://other.invalid" }).success).toBe(false);
  });

  it("uses S256, binds only the dedicated bucket, inherits all bindings and discards credentials", async () => {
    const { store, params, callback, values } = await start();
    const { cf, request } = provider();
    expect(params.get("scope")).toBe("workers-scripts.write workers-r2.write");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("redirect_uri")).toBe(BASE + "/settings/cloudflare");
    await expect(finishSetup(store, target, "owner", callback, request)).resolves.toEqual({ status: "deploying" });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cf.verifier));
    expect(params.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
    expect(cf.patches).toEqual([{ bindings: [
      ...cf.bindings.map(({ name }) => ({ name, type: "inherit" })),
      { name: "FILES", type: "r2_bucket", bucket_name: "talorys-alpha123-files" },
    ] }]);
    expect(cf.revoked).toBe(1);
    expect(JSON.stringify([...values])).not.toMatch(/ephemeral-access|one-time-code|verifier/);
    await expect(finishSetup(store, target, "owner", callback, request)).rejects.toMatchObject({ details: { kind: "expired" } });
    expect(cf.exchanges).toBe(1);
  });

  it("rejects foreign sessions, origin changes, mismatched state and cancelled or expired flows before token exchange", async () => {
    const { store, callback, values } = await start();
    const { cf, request } = provider();
    await expect(finishSetup(store, target, "another", callback, request)).rejects.toThrow();
    await expect(finishSetup(store, { ...target, redirect: "https://other.invalid" }, "owner", callback, request)).rejects.toThrow();
    await expect(finishSetup(store, target, "owner", { ...callback, state: crypto.randomUUID() }, request)).rejects.toThrow();
    await expect(finishSetup(store, target, "owner", { state: callback.state }, request)).resolves.toEqual({ status: "cancelled" });
    const next = await start(values);
    Object.assign(values.get("files.oauth.pending") as object, { expires: 1 });
    await expect(finishSetup(store, target, "owner", next.callback, request)).rejects.toThrow();
    expect(cf.exchanges).toBe(0);
  });

  it.each(["collision", "access", "changed"])("stops on %s without provisioning or exposing provider responses", async (kind) => {
    const { store, callback } = await start();
    const { cf, request } = provider();
    if (kind === "collision") cf.bucket = true;
    if (kind === "access") cf.denied = true;
    if (kind === "changed") cf.bindings.push({ name: "FILES", type: "r2_bucket" });
    await expect(finishSetup(store, target, "owner", callback, request)).rejects.toMatchObject({
      details: { kind }, message: "Cloudflare setup could not be completed.",
    });
    expect(cf.creates).toBe(0);
    expect(cf.patches).toHaveLength(0);
    expect(cf.revoked).toBe(1);
  });

  it("resumes an interrupted binding update with a new authorization and no duplicate bucket", async () => {
    const { store, callback, values } = await start();
    const { cf, request } = provider();
    cf.failPatch = true;
    await expect(finishSetup(store, target, "owner", callback, request)).rejects.toThrow();
    cf.failPatch = false;
    const next = await start(values);
    await expect(finishSetup(store, target, "owner", next.callback, request)).resolves.toEqual({ status: "deploying" });
    expect(cf.creates).toBe(1);
    expect(cf.revoked).toBe(2);
  });
});

describe("Maintainer Cloudflare client", () => {
  const env = { TALORYS_INSTALLATION_ID: "alpha123", TALORYS_ACCOUNT_ID: account } as Env;
  const site = "https://talorys-alpha123-web.pages.dev";
  const config = { origin: "https://auth.example.org", clientId: "published", trustedOrigins: ["https://team.example.org"] };
  const managed = setupTarget(env, site, config)!;
  const shared = { shared: true, accept_billing: true } as const;

  it("selects the release client only for supported installations and rejects caller overrides", async () => {
    expect(managed.shared?.client).toBe(config.clientId);
    expect(setupTarget(env, config.trustedOrigins[0]!, config)?.shared).toEqual(managed.shared);
    for (const origin of [site + ".evil.test", "https://talorys-other-web.pages.dev", "https://other.example.org"]) {
      expect(setupTarget(env, origin, config)?.shared).toBeNull();
    }
    expect(setupTarget({ ...env, TALORYS_ACCOUNT_ID: undefined }, site, config)?.shared).toBeNull();
    for (const origin of ["", "https://auth.test/path", "http://auth.test", "https://user@evil.test"]) {
      expect(setupTarget(env, site, { ...config, origin })?.shared).toBeNull();
    }
    for (const extra of [{ accept_billing: false }, { client_id: "fake" }, { account_id: account }, { redirect: site }]) {
      expect(startSchema.safeParse({ ...shared, ...extra }).success).toBe(false);
    }
    const { store } = await start();
    await expect(beginSetup(store, { ...managed, shared: null }, "owner", shared)).rejects.toThrow();
    const manual = await beginSetup(store, managed, "owner", input);
    expect(new URL(manual.url).searchParams.get("redirect_uri")).toBe(managed.redirect);
  });

  it("exchanges the code locally with the fixed relay callback and original verifier only once", async () => {
    const { store, values } = await start();
    const { url } = await beginSetup(store, managed, "owner", startSchema.parse(shared));
    const relay = new URL(url);
    expect(relay.origin).toBe(config.origin);
    expect(relay.search).toBe("");
    const params = new URLSearchParams(relay.hash.slice(1));
    expect([...params.keys()].sort()).toEqual(["challenge", "client", "state"]);
    expect(params.get("client")).toBe(config.clientId);
    const callback = { code: "one-time-code", state: params.get("state")! };
    const { cf, request } = provider(config.origin + "/");
    for (const changed of [{ ...managed, shared: null }, { ...managed, redirect: "https://foreign.test/settings/cloudflare" }]) {
      await expect(finishSetup(store, changed, "owner", callback, request)).rejects.toThrow();
    }
    expect(cf.exchanges).toBe(0);
    await expect(finishSetup(store, managed, "owner", callback, request)).resolves.toEqual({ status: "deploying" });
    expect(Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cf.verifier))).toString("base64url"))
      .toBe(params.get("challenge"));
    await expect(finishSetup(store, managed, "owner", callback, request)).rejects.toThrow();
    expect(cf.exchanges).toBe(1);
    expect(cf.revoked).toBe(1);
    expect(JSON.stringify([...values])).not.toMatch(/ephemeral-access|one-time-code|verifier/);
  });
});
