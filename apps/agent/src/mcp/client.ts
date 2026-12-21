import {
  Client,
  type CallToolResult,
  type OAuthClientProvider,
  OAuthError,
  StreamableHTTPClientTransport,
  type Tool,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { TALORYS_VERSION } from "@talorys/shared";
import { McpEndpointError } from "./url";
import { StaleOAuthError } from "./oauth";

/** Limits for one remote server. Responses past the byte limit are cut off with an error. */
export const MCP_LIMITS = {
  connectTimeoutMs: 10_000,
  discoverTimeoutMs: 15_000,
  callTimeoutMs: 30_000,
  maxResponseBytes: 2 * 1024 * 1024,
  maxToolsPerServer: 200,
  maxListPages: 5,
  /** A cached session older than this is closed and opened again on next use. */
  idleMs: 2 * 60_000,
} as const;

/** Raised when session acquisition detects its caller's authorization or permission snapshot is no longer current. */
export class StaleSessionError extends Error {
  constructor(message = "This server's authorization or permissions changed.") {
    super(message);
    this.name = "StaleSessionError";
  }
}

/** A failure whose message is safe to show the owner; `kind` drives the stored server status. */
export class McpConnectionError extends Error {
  constructor(
    readonly kind: "auth" | "oauth" | "unavailable" | "timeout" | "blocked" | "protocol",
    message: string,
  ) {
    super(message);
    this.name = "McpConnectionError";
  }
}

const SAFE_MESSAGES: Record<McpConnectionError["kind"], string> = {
  auth: "This server requires authentication, or the credential was rejected.",
  oauth: "Signing in to this server failed. Try again, or check that it supports OAuth sign-in for new apps (dynamic client registration).",
  unavailable: "The MCP server is temporarily unavailable.",
  timeout: "The MCP server took too long to respond.",
  blocked: "Talorys blocked a request the MCP server asked for.",
  protocol: "The MCP server sent a response Talorys couldn't use.",
};

function statusOf(error: unknown): number | undefined {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const status = (e as { status?: unknown }).status ?? (e as { data?: { status?: unknown } }).data?.status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

/** Maps any SDK, network or policy error to a safe `McpConnectionError`. Raw details are logged, never returned. */
export function classifyMcpError(error: unknown): McpConnectionError {
  if (error instanceof McpConnectionError) return error;
  if (error instanceof McpEndpointError) return new McpConnectionError("blocked", error.message);
  const status = statusOf(error);
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  let kind: McpConnectionError["kind"];
  if (error instanceof UnauthorizedError || status === 401 || status === 403) kind = "auth";
  else if (error instanceof OAuthError || /oauth|authorization server|registration|invalid_grant|invalid_client/i.test(text)) kind = "oauth";
  else if (/timeout|timed out|AbortError/i.test(text)) kind = "timeout";
  else if (status !== undefined && status >= 500) kind = "unavailable";
  else if (status !== undefined || /fetch|network|connect|ECONN|DNS|socket/i.test(text)) kind = "unavailable";
  else kind = "protocol";
  console.warn("mcp.error", kind, status ?? "", text.slice(0, 300));
  return new McpConnectionError(kind, SAFE_MESSAGES[kind]);
}

/** Counts bytes as a body streams and fails it past `max`, so a huge or endless response can't exhaust memory. */
function limitBody(res: Response, max: number): Response {
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > max) throw new McpConnectionError("protocol", "The MCP server's response was too large.");
  if (!res.body) return res;
  let total = 0;
  const counted = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > max) controller.error(new McpConnectionError("protocol", "The MCP server's response was too large."));
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/**
 * How a session authenticates. OAuth tokens are added by the SDK from the provider; `allowOrigin`
 * vets the authorization server's origin before Talorys talks to it.
 */
export type SessionAuth =
  | { kind: "none" }
  | { kind: "bearer"; token: string }
  | { kind: "oauth"; provider: OAuthClientProvider; allowOrigin: (url: URL) => Promise<void>; authGeneration: number };

/**
 * The only way MCP traffic leaves Talorys. Requests go to the configured origin, except OAuth
 * discovery, registration and token requests, which may reach an authorization server that passed
 * the same public-address checks. The bearer token is attached here and only for the MCP origin;
 * an OAuth access token never travels to another origin either. Redirects are refused instead of
 * followed, and response bodies are size-limited. The standalone GET event stream is declined as
 * "not supported", so no long-lived request keeps the Durable Object awake.
 */
export function guardedFetch(endpoint: URL, auth: SessionAuth, base: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const sameOrigin = url.origin === endpoint.origin;
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    if (!sameOrigin) {
      if (auth.kind !== "oauth") throw new McpConnectionError("blocked", "The MCP server tried to send Talorys to a different address.");
      await auth.allowOrigin(url);
      if (/^(bearer|dpop) /i.test(headers.get("authorization") ?? "")) headers.delete("authorization");
    } else {
      if (request.method === "GET" && url.pathname === endpoint.pathname && (headers.get("accept") ?? "").includes("text/event-stream")) {
        return new Response(null, { status: 405, statusText: "Method Not Allowed" });
      }
      if (auth.kind === "bearer") headers.set("authorization", `Bearer ${auth.token}`);
      else if (auth.kind === "none") headers.delete("authorization");
    }
    const response = await base(new Request(request, { headers, redirect: "manual" }));
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new McpConnectionError("blocked", "The MCP server answered with a redirect. Use the server's final URL instead.");
    }
    return limitBody(response, MCP_LIMITS.maxResponseBytes);
  }) as typeof fetch;
}

const sessionKey = (endpoint: URL, auth: SessionAuth) =>
  `${endpoint.href}\n${auth.kind}\n${auth.kind === "bearer" ? auth.token : auth.kind === "oauth" ? String(auth.authGeneration) : ""}`;

function transportFor(endpoint: URL, auth: SessionAuth, base: typeof fetch): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(endpoint, {
    fetch: guardedFetch(endpoint, auth, base),
    ...(auth.kind === "oauth" ? { authProvider: auth.provider } : {}),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1 },
  });
}

interface Session {
  client: Client;
  /** Identifies the endpoint and credential the session was opened with. */
  key: string;
  lastUsed: number;
}

interface SessionEntry {
  key: string;
  authGeneration?: number;
  promise: Promise<Session>;
}

/**
 * Live MCP sessions, in memory only, opened on demand and reused for a short while. Nothing about
 * a session is persisted: after a restart the next call simply opens a new one. There is no
 * background polling or automatic reconnect loop; each call makes at most one connection attempt.
 */
export class McpSessions {
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(private readonly fetcher: () => typeof fetch) {}

  private async open(endpoint: URL, auth: SessionAuth): Promise<Session> {
    const client = new Client({ name: "talorys", version: TALORYS_VERSION }, { capabilities: {} });
    const transport = transportFor(endpoint, auth, this.fetcher());
    try {
      await client.connect(transport, { timeout: MCP_LIMITS.connectTimeoutMs });
    } catch (error) {
      await client.close().catch(() => {});
      if (error instanceof StaleOAuthError) throw error;
      throw classifyMcpError(error);
    }
    return { client, key: sessionKey(endpoint, auth), lastUsed: Date.now() };
  }

  private closeEntry(serverId: string, entry: SessionEntry): void {
    if (this.sessions.get(serverId) === entry) this.sessions.delete(serverId);
    // Detach immediately so a hung or slow stale connection never blocks reauthorization or a new session;
    // close the underlying client as soon as the detached promise settles.
    void entry.promise.then((session) => session.client.close().catch(() => {})).catch(() => {});
  }

  /**
   * A session for the server, reusing a fresh one opened with the same endpoint and credential.
   * `verify` runs before a new session is opened (the DNS check), not on reuse.
   * `isCurrent` rejects stale session establishment so an older authorization generation cannot
   * replace or remove a newer session.
   */
  async get(
    serverId: string,
    endpoint: URL,
    auth: SessionAuth,
    verify: () => Promise<void>,
    isCurrent?: () => boolean,
  ): Promise<{ client: Client; reused: boolean; key: string }> {
    const stale = () => new StaleSessionError();
    if (isCurrent && !isCurrent()) throw stale();

    const key = sessionKey(endpoint, auth);
    const authGeneration = auth.kind === "oauth" ? auth.authGeneration : undefined;
    const cached = this.sessions.get(serverId);
    if (cached) {
      if (authGeneration !== undefined && cached.authGeneration !== undefined && cached.authGeneration > authGeneration) {
        throw stale();
      }
      const session = await cached.promise.catch(() => null);
      if (isCurrent && !isCurrent()) throw stale();
      if (
        session
        && session.key === key
        && Date.now() - session.lastUsed < MCP_LIMITS.idleMs
        && this.sessions.get(serverId) === cached
      ) {
        session.lastUsed = Date.now();
        return { client: session.client, reused: true, key };
      }
      // Close only the specific entry we inspected, never a newer entry that replaced it.
      await this.closeEntry(serverId, cached);
    }

    if (isCurrent && !isCurrent()) throw stale();
    const existing = this.sessions.get(serverId);
    if (existing && authGeneration !== undefined && existing.authGeneration !== undefined && existing.authGeneration > authGeneration) {
      throw stale();
    }

    const entry: SessionEntry = {
      key,
      authGeneration,
      promise: verify().then(() => {
        if (isCurrent && !isCurrent()) throw stale();
        return this.open(endpoint, auth);
      }),
    };
    this.sessions.set(serverId, entry);
    try {
      const session = await entry.promise;
      if ((isCurrent && !isCurrent()) || this.sessions.get(serverId) !== entry) {
        if (this.sessions.get(serverId) === entry) this.sessions.delete(serverId);
        await session.client.close().catch(() => {});
        throw stale();
      }
      return { client: session.client, reused: false, key };
    } catch (error) {
      if (this.sessions.get(serverId) === entry) this.sessions.delete(serverId);
      throw error;
    }
  }

  /** Redeems an OAuth authorization code (PKCE) and stores the tokens through the provider. */
  async finishOAuth(endpoint: URL, auth: Extract<SessionAuth, { kind: "oauth" }>, code: string, iss?: string): Promise<void> {
    await transportFor(endpoint, auth, this.fetcher()).finishAuth(code, iss);
  }

  /**
   * Closes the server's cached session. When `onlyKey` or `maxAuthGeneration` is provided,
   * never closes or removes a session belonging to a newer authorization generation.
   */
  async close(serverId: string, opts?: { onlyKey?: string; maxAuthGeneration?: number }): Promise<void> {
    const cached = this.sessions.get(serverId);
    if (!cached) return;
    if (opts?.onlyKey !== undefined && cached.key !== opts.onlyKey) return;
    if (opts?.maxAuthGeneration !== undefined && cached.authGeneration !== undefined && cached.authGeneration > opts.maxAuthGeneration) {
      return;
    }
    await this.closeEntry(serverId, cached);
  }

  /** The server's tools, paging through at most `maxListPages` pages and `maxToolsPerServer` tools. */
  async listTools(client: Client): Promise<{ tools: Tool[]; truncated: boolean }> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MCP_LIMITS.maxListPages; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: MCP_LIMITS.discoverTimeoutMs });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor || tools.length >= MCP_LIMITS.maxToolsPerServer) break;
    }
    return { tools: tools.slice(0, MCP_LIMITS.maxToolsPerServer), truncated: !!cursor || tools.length > MCP_LIMITS.maxToolsPerServer };
  }

  callTool(client: Client, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    return client.callTool(
      { name, arguments: args },
      { timeout: MCP_LIMITS.callTimeoutMs, maxTotalTimeout: MCP_LIMITS.callTimeoutMs, ...(signal ? { signal } : {}) },
    ) as Promise<CallToolResult>;
  }
}
