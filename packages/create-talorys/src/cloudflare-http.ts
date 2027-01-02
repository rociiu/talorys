import { EnvHttpProxyAgent } from "undici";
import { CliError } from "./errors";

export type Credentials =
  | { type: "oauth" | "api_token"; token: string }
  | { type: "api_key"; key: string; email: string };

function field(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

export function credentials(value: unknown): Credentials {
  if (value && typeof value === "object" && "type" in value) {
    const { type } = value;
    if ((type === "oauth" || type === "api_token") && "token" in value && field(value.token)) {
      return { type, token: value.token };
    }
    if (type === "api_key" && "key" in value && field(value.key) && "email" in value && field(value.email) && /^[^@]+@[^@]+$/.test(value.email)) {
      return { type, key: value.key, email: value.email };
    }
  }
  throw new CliError("Wrangler returned unsupported Cloudflare credentials.", "Check your Wrangler login or Cloudflare environment variables.");
}

export function authHeaders(auth: Credentials): Record<string, string> {
  return auth.type === "api_key" ? { "x-auth-key": auth.key, "x-auth-email": auth.email } : { authorization: `Bearer ${auth.token}` };
}

// Keep proxy selection local to the request. Node and Undici ship different
// FormData iterator declarations for the same dispatcher interface.
export function proxyOptions(init: RequestInit, dispatcher: EnvHttpProxyAgent): RequestInit {
  return { ...init, dispatcher } as unknown as RequestInit;
}

// One dispatcher per control-plane request. Consume the body before closing it.
// Node 22.12's built-in fetch accepts an Undici dispatcher but ignores proxy env by default.
export async function requestJson(url: string, init: RequestInit, timeoutMs = 30_000, resource: "Worker" | "Pages" = "Worker") {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let dispatcher: EnvHttpProxyAgent | undefined;
  try {
    dispatcher = new EnvHttpProxyAgent();
    const response = await fetch(url, proxyOptions({ ...init, redirect: "error", signal }, dispatcher));
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new CliError(
        `Cloudflare refused the ${resource} request (HTTP ${response.status}).`,
        response.status === 401 ? "Check your credentials or renew your Wrangler login." : resource === "Worker" ? "Check the selected account and Workers Scripts permissions." : "Check the selected account and Cloudflare Pages permissions.",
      );
    }
    return { response, data: await response.json() };
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(resource === "Worker" ? "Cannot confirm Worker privacy." : "Cannot confirm Pages project identity.", "Check your network, proxy, trusted CA and Wrangler login, then retry.");
  } finally {
    await dispatcher?.destroy().catch(() => undefined);
  }
}
