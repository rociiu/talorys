import {
  WEB_SEARCH_KEY_SECRETS,
  WEB_SEARCH_KEYLESS,
  WEB_SEARCH_PROVIDER_NAMES,
  WEB_SEARCH_PROVIDERS,
  type WebSearchPolicy,
  type WebSearchProvider,
  type WebSearchStatus,
} from "@talorys/shared";
import type { Env } from "../env";
import { ToolError } from "../tools/registry";
import type { ActivityLog } from "./usage";
import type { SettingsService } from "./settings";
import { clip } from "./text";

export const WEB_SEARCH_LIMITS = {
  maxResults: 5,
  maxTitle: 200,
  maxExcerpt: 500,
  maxCallsPerTurn: 2,
  timeoutMs: 10_000,
  /** Largest provider response Talorys reads. */
  maxResponseBytes: 512 * 1024,
} as const;

export interface WebSearchResult {
  title: string;
  url: string;
  excerpt: string;
  published?: string;
}

/** The fixed endpoint each provider is called at. Only the query and fixed options are sent. */
const ENDPOINTS: Record<WebSearchProvider, string> = {
  tavily: "https://api.tavily.com/search",
  exa: "https://api.exa.ai/search",
  youcom: "https://ydc-index.io/v1/search",
  keenable: "https://api.keenable.ai/v1/search",
};

/** You.com's free MCP server: what You.com searches use when no YDC_API_KEY is set. */
export const YOUCOM_MCP_ENDPOINT = "https://api.you.com/mcp/free";
/** Sent on You.com requests only, so You.com can tell traffic from this integration apart. */
export const YOUCOM_USER_AGENT = "youdotcom-integration/rociiu-talorys";
const MCP_REQUEST_ID = 1;
/** What Keenable searches use when no KEENABLE_API_KEY is set. */
export const KEENABLE_PUBLIC_ENDPOINT = "https://api.keenable.ai/v1/search/public";
/** Sent on Keenable requests only. The public endpoint requires the calling app's name. */
export const KEENABLE_TITLE = "Talorys";

function endpoint(provider: WebSearchProvider, key: string | null): string {
  if (!key && provider === "youcom") return YOUCOM_MCP_ENDPOINT;
  if (!key && provider === "keenable") return KEENABLE_PUBLIC_ENDPOINT;
  return ENDPOINTS[provider];
}

/**
 * With a key, You.com's search API. Without one, a single `tools/call` to You.com's free MCP server
 * (the server answers without a session). Both send only the query and fixed options.
 */
function youcomRequest(key: string | null, query: string): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": YOUCOM_USER_AGENT };
  if (key) {
    headers.accept = "application/json";
    headers["x-api-key"] = key;
    return { method: "POST", headers, body: JSON.stringify({ query, count: WEB_SEARCH_LIMITS.maxResults }) };
  }
  headers.accept = "application/json, text/event-stream";
  const call = {
    jsonrpc: "2.0",
    id: MCP_REQUEST_ID,
    method: "tools/call",
    params: { name: "you-search", arguments: { query, count: WEB_SEARCH_LIMITS.maxResults, extraction: "none", knowledge: { mode: "off" } } },
  };
  return { method: "POST", headers, body: JSON.stringify(call) };
}

/** Keenable takes the same body with and without a key; only the endpoint and the key header differ. */
function keenableRequest(key: string | null, query: string): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json", "x-keenable-title": KEENABLE_TITLE };
  if (key) headers["x-api-key"] = key;
  return { method: "POST", headers, body: JSON.stringify({ query, max_results: WEB_SEARCH_LIMITS.maxResults }) };
}

function request(provider: WebSearchProvider, key: string | null, query: string): RequestInit {
  if (provider === "youcom") return youcomRequest(key, query);
  if (provider === "keenable") return keenableRequest(key, query);
  if (!key) throw new ToolError(`${WEB_SEARCH_PROVIDER_NAMES[provider]} needs an API key.`);
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (provider === "tavily") {
    headers.authorization = `Bearer ${key}`;
    return {
      method: "POST",
      headers,
      body: JSON.stringify({ query, search_depth: "basic", max_results: WEB_SEARCH_LIMITS.maxResults, include_answer: false, include_raw_content: false, include_images: false }),
    };
  }
  headers["x-api-key"] = key;
  return {
    method: "POST",
    headers,
    body: JSON.stringify({ query, type: "auto", numResults: WEB_SEARCH_LIMITS.maxResults, contents: { text: { maxCharacters: WEB_SEARCH_LIMITS.maxExcerpt } } }),
  };
}

const oneLine = (value: unknown, max: number) => (typeof value === "string" ? clip(value.replace(/\s+/g, " ").trim(), max) : "");

function safeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** You.com groups results by section: `{ results: { web: [...], news: [...] } }`. Web results come first. */
function youcomItems(body: unknown): unknown[] {
  const results = body && typeof body === "object" ? (body as { results?: unknown }).results : null;
  if (!results || typeof results !== "object" || Array.isArray(results)) return [];
  const sections = results as { web?: unknown; news?: unknown };
  return [...list(sections.web), ...list(sections.news)];
}

/** A You.com result's excerpt: its description, else its snippets. */
function youcomExcerpt(r: Record<string, unknown>): unknown {
  if (typeof r.description === "string" && r.description.trim()) return r.description;
  return list(r.snippets).filter((s) => typeof s === "string").join(" ");
}

/**
 * Reads the answer of You.com's MCP `tools/call`, sent as a server-sent event stream (or plain JSON).
 * Returns the search body the tool carries, `"error"` when the tool reported a failure, or null when
 * there is nothing readable.
 */
export function parseYoucomMcp(text: string): { body: unknown } | { error: string } | null {
  const messages: unknown[] = [];
  const whole = tryParse(text);
  if (whole !== undefined) messages.push(...(Array.isArray(whole) ? whole : [whole]));
  else for (const line of text.split(/\r?\n/)) if (line.startsWith("data:")) messages.push(tryParse(line.slice(5).trim()));
  const reply = messages.find((m): m is { result?: unknown; error?: unknown } => !!m && typeof m === "object" && (m as { id?: unknown }).id === MCP_REQUEST_ID);
  if (!reply) return null;
  if (reply.error) {
    // Kept only so a rate limit can be recognised; never shown to the owner.
    const message = (reply.error as { message?: unknown }).message;
    return { error: typeof message === "string" ? message : "" };
  }
  const result = reply.result as { isError?: unknown; content?: unknown; structuredContent?: unknown } | undefined;
  if (!result || typeof result !== "object") return null;
  const first = list(result.content).find((c): c is { text: string } => !!c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string");
  if (result.isError) return { error: first?.text ?? "" };
  const body = first ? tryParse(first.text) : undefined;
  if (body !== undefined) return { body };
  return result.structuredContent === undefined ? null : { body: result.structuredContent };
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the provider's results into one shape, dropping anything without a usable http(s) link. */
export function parseResults(provider: WebSearchProvider, body: unknown): WebSearchResult[] {
  const raw =
    provider === "youcom" ? youcomItems(body)
    : body && typeof body === "object" ? list((body as { results?: unknown }).results)
    : [];
  const out: WebSearchResult[] = [];
  for (const item of raw) {
    if (out.length >= WEB_SEARCH_LIMITS.maxResults) break;
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const url = safeUrl(r.url);
    if (!url) continue;
    const published = provider === "tavily" ? r.published_date : provider === "youcom" ? r.page_age : provider === "keenable" ? r.published_at : r.publishedDate;
    const excerpt = provider === "tavily" ? r.content : provider === "youcom" ? youcomExcerpt(r) : provider === "keenable" ? r.snippet : r.text;
    out.push({
      title: oneLine(r.title, WEB_SEARCH_LIMITS.maxTitle) || new URL(url).host,
      url,
      excerpt: oneLine(excerpt, WEB_SEARCH_LIMITS.maxExcerpt),
      ...(typeof published === "string" && published ? { published: published.slice(0, 10) } : {}),
    });
  }
  return out;
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > WEB_SEARCH_LIMITS.maxResponseBytes) {
      await reader.cancel();
      throw new ToolError("The search provider sent too much data.");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

function limitReached(provider: WebSearchProvider, keyless: boolean): string {
  return `${WEB_SEARCH_PROVIDER_NAMES[provider]}'s usage limit was reached. Try again later${keyless ? `, or set the ${WEB_SEARCH_KEY_SECRETS[provider]} Worker secret for higher limits` : ""}.`;
}

/** What the active web search is right now; null when it is off or the chosen provider has no key. */
export interface ActiveWebSearch {
  provider: WebSearchProvider;
  policy: WebSearchPolicy;
}

/** Controlled diagnostic categories for Worker logs; raw exception text is never logged. */
type WebSearchFailureReason = "timeout" | "unsupported_redirect_option" | "network_or_request_error" | "unexpected_error";

function classifyFetchFailure(error: unknown, timedOut: boolean): WebSearchFailureReason {
  if (timedOut) return "timeout";
  if (error instanceof TypeError) {
    return /invalid redirect value/i.test(error.message) ? "unsupported_redirect_option" : "network_or_request_error";
  }
  return "unexpected_error";
}

/**
 * The built-in web search: one fixed endpoint per provider, called with only the query. It never
 * fetches a page or a URL the model chose.
 */
export class WebSearchService {
  /** Replaced in tests with an offline fake. */
  fetch: typeof fetch = (input, init) => fetch(input, init);

  constructor(
    private readonly env: Pick<Env, "TAVILY_API_KEY" | "EXA_API_KEY" | "YDC_API_KEY" | "KEENABLE_API_KEY">,
    private readonly settings: SettingsService,
    private readonly activity: ActivityLog,
  ) {}

  private key(provider: WebSearchProvider): string | null {
    return this.env[WEB_SEARCH_KEY_SECRETS[provider]]?.trim() || null;
  }

  /** A provider can be used when it has a key, or when it works without one. */
  configured(provider: WebSearchProvider): boolean {
    return this.key(provider) !== null || WEB_SEARCH_KEYLESS.includes(provider);
  }

  status(): WebSearchStatus {
    return {
      providers: WEB_SEARCH_PROVIDERS.map((id) => ({ id, name: WEB_SEARCH_PROVIDER_NAMES[id], configured: this.configured(id), secret: WEB_SEARCH_KEY_SECRETS[id], keyless: this.key(id) === null && WEB_SEARCH_KEYLESS.includes(id) })),
    };
  }

  active(): ActiveWebSearch | null {
    const { provider, policy } = this.settings.get().webSearch;
    if (provider === "off" || !this.configured(provider)) return null;
    return { provider, policy };
  }

  /** Searches with the provider that is active now. Logs the provider and outcome, never the query. */
  async search(query: string, signal?: AbortSignal, expected?: ActiveWebSearch): Promise<{ provider: WebSearchProvider; results: WebSearchResult[] }> {
    const active = this.active();
    if (!active) throw new ToolError("Web search is turned off.");
    if (expected && (active.provider !== expected.provider || active.policy !== expected.policy)) {
      throw new ToolError("Web search settings changed. Ask again to use the current settings.");
    }
    signal?.throwIfAborted();
    const { provider } = active;
    const name = WEB_SEARCH_PROVIDER_NAMES[provider];
    const key = this.key(provider);
    const keyless = !key;
    const keylessYoucom = provider === "youcom" && keyless;
    const started = Date.now();
    const log = (outcome: string) => this.activity.record("web_search.call", `${name} → ${outcome} (${Date.now() - started} ms)`);
    const timeout = AbortSignal.timeout(WEB_SEARCH_LIMITS.timeoutMs);
    let response: Response;
    try {
      // Workers rejects redirect: "error" without the fetch_redirect_error flag; "manual" still blocks redirects via !response.ok below.
      response = await this.fetch(endpoint(provider, key), { ...request(provider, key, query), redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      if (signal?.aborted) throw error;
      console.error("Web search request failed", { provider, reason: classifyFetchFailure(error, timeout.aborted) });
      log(timeout.aborted ? "timed out" : "unreachable");
      throw new ToolError(timeout.aborted ? `${name} didn't answer in time.` : `Couldn't reach ${name}.`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      log(`HTTP ${response.status}`);
      const reason =
        (response.status === 401 || response.status === 403) && !keyless ? `${name} rejected the API key.`
        : response.status === 429 || response.status === 432 || response.status === 402 ? limitReached(provider, keyless)
        : `${name} returned an error (HTTP ${response.status}).`;
      throw new ToolError(reason);
    }
    let body: unknown;
    try {
      const text = await readCapped(response);
      body = keylessYoucom ? parseYoucomMcp(text) : JSON.parse(text);
      if (keylessYoucom && body === null) throw new SyntaxError("unreadable MCP reply");
    } catch (error) {
      log("unreadable response");
      if (error instanceof ToolError) throw error;
      throw new ToolError(`${name} sent a response Talorys couldn't read.`);
    }
    if (keylessYoucom) {
      const reply = body as ReturnType<typeof parseYoucomMcp> & object;
      if ("error" in reply) {
        const limited = /rate.?limit|too many|quota/i.test(reply.error);
        log(limited ? "usage limit reached" : "error");
        throw new ToolError(limited ? limitReached(provider, true) : `${name} returned an error.`);
      }
      body = reply.body;
    }
    const results = parseResults(provider, body);
    log(`${results.length} result(s)`);
    return { provider, results };
  }
}
