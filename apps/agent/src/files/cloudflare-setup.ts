import release from "../../../files-auth/config.json";
import { z } from "zod";
import type { Env } from "../env";
import type { SettingsService } from "../services/settings";
import { AppError } from "../api/errors";

const AUTH = "https://dash.cloudflare.com/oauth2";
const SCOPES = "workers-scripts.write workers-r2.write";
const PENDING = "files.oauth.pending";
const BUSY = "files.oauth.busy";
const CREATED = "files.oauth.created";
const accountId = z.string().regex(/^[a-f0-9]{32}$/);
const consent = z.object({
  accept_billing: z.literal(true),
}).strict();
export const startSchema = z.union([consent.extend({ shared: z.literal(true) }), consent.extend({
  client_id: z.string().trim().regex(/^[a-zA-Z0-9._-]{1,128}$/),
  account_id: accountId.optional(),
})]);
export const finishSchema = z.object({
  state: z.string().uuid(),
  code: z.string().min(1).max(4096).optional(),
}).strict();

type Store = Pick<SettingsService, "setJson" | "getJson" | "delete">;
interface Pending {
  state: string;
  verifier: string;
  client: string;
  session: string;
  account: string;
  redirect: string;
  callback?: string;
  expires: number;
}
type Binding = { name: string; type: string; text?: string; bucket_name?: string };
type Bucket = { name: string; creation_date?: string };
type Failure = "expired" | "access" | "collision" | "changed" | "failed" | "busy";
function failure(kind: Failure): never {
  throw new AppError(kind === "access" ? "FORBIDDEN" : "CONFLICT", "Cloudflare setup could not be completed.", { kind });
}

type Release = { origin: string; clientId: string; trustedOrigins: string[] };

function sharedClient(config: Release, site: string, installation: string) {
  if (!Array.isArray(config.trustedOrigins) || !/^[a-zA-Z0-9._-]{1,128}$/.test(config.clientId) || !/^https:\/\/[a-z0-9.-]+$/.test(config.origin)) return null;
  try {
    if (new URL(config.origin).origin !== config.origin || config.origin === site) return null;
  } catch { return null; }
  if (site !== `https://talorys-${installation}-web.pages.dev` && !config.trustedOrigins.includes(site)) return null;
  return { origin: config.origin, client: config.clientId };
}

export function setupTarget(env: Env, origin: string, config: Release = release) {
  const id = env.TALORYS_INSTALLATION_ID;
  if (env.FILES || !id || !/^[a-z][a-z0-9]{3,15}$/.test(id) || !origin.startsWith("https://")) return null;
  const worker = env.TALORYS_WORKER_NAME ?? `talorys-${id}-agent`;
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(worker)) return null;
  return {
    account: env.TALORYS_ACCOUNT_ID ?? null,
    shared: accountId.safeParse(env.TALORYS_ACCOUNT_ID).success ? sharedClient(config, origin, id) : null,
    worker,
    installation: id,
    bucket: `talorys-${id}-files`,
    redirect: `${origin}/settings/cloudflare`,
  };
}
type Target = NonNullable<ReturnType<typeof setupTarget>>;

export async function beginSetup(store: Store, target: Target, session: string, input: z.infer<typeof startSchema>) {
  const shared = "shared" in input ? target.shared : null;
  const client = "client_id" in input ? input.client_id : shared?.client;
  if (!client) failure("access");
  const account = target.account ?? ("account_id" in input ? input.account_id : undefined);
  if (!account || !accountId.safeParse(account).success || !input.accept_billing) failure("access");
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const state = crypto.randomUUID();
  const callback = shared ? shared.origin + "/" : target.redirect;
  const params = new URLSearchParams({
    client_id: client, redirect_uri: callback, response_type: "code", response_mode: "fragment",
    scope: SCOPES, state, code_challenge_method: "S256", code_challenge: challenge,
  });
  // Private internal settings are excluded from workspace exports. Only one pending consent per installation.
  store.setJson(PENDING, {
    account, session, client, callback, redirect: target.redirect, verifier, state, expires: Date.now() + 600_000,
  } satisfies Pending);
  if (shared) return { url: `${callback}#${new URLSearchParams({ state, challenge, client })}` };
  return { url: `${AUTH}/auth?${params}` };
}

export async function finishSetup(store: Store, target: Target, session: string, input: z.infer<typeof finishSchema>, request = fetch) {
  const pending = store.getJson<Pending>(PENDING);
  if (!pending || pending.state !== input.state || pending.session !== session || pending.redirect !== target.redirect ||
    (target.account && target.account !== pending.account)) failure("expired");
  if (pending.callback && pending.callback !== target.redirect &&
    (pending.callback !== target.shared?.origin + "/" || pending.client !== target.shared?.client)) failure("expired");
  // Consume before the first await so simultaneous callbacks cannot replay a code.
  store.delete(PENDING);
  if (pending.expires <= Date.now()) failure("expired");
  if (!input.code) return { status: "cancelled" };
  if ((store.getJson<number>(BUSY) ?? 0) > Date.now()) failure("busy");
  store.setJson(BUSY, Date.now() + 120_000);
  const post = (path: string, params: Record<string, string>) => request(`${AUTH}/${path}`, {
    method: "POST", redirect: "error", body: new URLSearchParams({ client_id: pending.client, ...params }),
    signal: AbortSignal.timeout(10_000),
  });
  let token: string | undefined;
  try {
    const exchange = await post("token", {
      grant_type: "authorization_code", code_verifier: pending.verifier, code: input.code, redirect_uri: pending.callback ?? pending.redirect,
    });
    if (!exchange.ok) failure("access");
    const result = await exchange.json<{ access_token?: string }>();
    if (typeof result.access_token !== "string" || !result.access_token) failure("access");
    token = result.access_token;
    await connectBucket(store, target, pending.account, token, request);
    return { status: "deploying" };
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Provider errors may include confidential request details. Never log or relay them.
    failure("failed");
  } finally {
    store.delete(BUSY);
    if (token) await post("revoke", { token, token_type_hint: "access_token" }).catch(() => {});
  }
}

async function connectBucket(store: Store, target: Target, account: string, token: string, request: typeof fetch) {
  const { worker, bucket, installation } = target;
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  async function call<T>(path: string, init: RequestInit = {}, allowMissing = false): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const res = await request(base + path, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(12_000) });
    const body = await res.json<{ success: boolean; result: T; errors?: { code: number }[] }>();
    if (allowMissing && res.status === 404 && body.errors?.some((e) => e.code === 10006)) return null as T;
    if (!res.ok || !body.success) failure(res.status === 401 || res.status === 403 ? "access" : res.status === 409 ? "collision" : "failed");
    return body.result;
  }
  const path = `/workers/scripts/${worker}/settings`;
  async function bindings() {
    const { bindings } = await call<{ bindings: Binding[] }>(path);
    if (!Array.isArray(bindings) || !bindings.some((b) => b.name === "TALORYS_INSTALLATION_ID" &&
      b.type === "plain_text" && b.text === installation) || !bindings.some((b) => b.name === "TalorysAgent" &&
      b.type === "durable_object_namespace") || bindings.some((b) => !b.name || b.name === "FILES")) failure("changed");
    return bindings;
  }
  const before = await bindings();
  const receipt = store.getJson<{ account: string; bucket: string; created: string }>(CREATED);
  const existing = await call<Bucket | null>(`/r2/buckets/${bucket}`, {}, true);
  if (existing) {
    if (!receipt || receipt.account !== account || receipt.bucket !== bucket || !existing.creation_date ||
      receipt.created !== existing.creation_date || existing.name !== bucket) failure("collision");
  } else {
    if (receipt) failure("changed");
    const created = await call<Bucket>("/r2/buckets", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: bucket, storageClass: "Standard" }),
    });
    if (created.name !== bucket || !created.creation_date) failure("failed");
    // A retry after a failed binding update may resume only with this exact bucket.
    store.setJson(CREATED, { account, bucket, created: created.creation_date });
  }
  const current = await bindings();
  if (JSON.stringify(before) !== JSON.stringify(current)) failure("changed");
  const form = new FormData();
  form.set("settings", JSON.stringify({
    bindings: [
      ...current.map(({ name }) => ({ name, type: "inherit" })),
      { name: "FILES", type: "r2_bucket", bucket_name: bucket },
    ],
  }));
  await call(path, { method: "PATCH", body: form });
}
