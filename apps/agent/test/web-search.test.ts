import { beforeEach, describe, expect, it, vi } from "vitest";
import { inAgent, loggedIn, readSse, type Client } from "./helpers";
import { ToolError, ToolExecutor } from "../src/tools/registry";
import { webSearchTools } from "../src/tools/web";
import { parseResults, parseYoucomMcp, WEB_SEARCH_LIMITS, WebSearchService } from "../src/services/web-search";
import { SettingsService } from "../src/services/settings";
import { exportData, importData } from "../src/services/backup";
import { isRemoteAllowed } from "../src/remote/allowlist";

interface FakeSearch {
  requests: { url: string; redirect: string; headers: Record<string, string>; body: any }[];
  respond: (url: string) => Response;
}

const TAVILY_BODY = {
  results: [
    { title: "Node.js 24 is out", url: "https://nodejs.org/en/blog/release/v24.0.0", content: "Node.js 24   ships V8 13.6\nand npm 11.", published_date: "2026-05-06T00:00:00Z" },
    { title: "Bad link", url: "javascript:alert(1)", content: "dropped" },
  ],
};

function fakeSearch(respond: FakeSearch["respond"] = () => Response.json(TAVILY_BODY)): FakeSearch {
  return { requests: [], respond };
}

async function useFake(f: FakeSearch): Promise<void> {
  await inAgent((a) => {
    a.services.webSearch.fetch = async (input, init) => {
      // Constructing a real Workers Request validates init options (such as redirect) in workerd.
      const req = new Request(input, init);
      f.requests.push({ url: req.url, redirect: req.redirect, headers: Object.fromEntries(req.headers.entries()), body: JSON.parse(await req.text()) });
      return f.respond(req.url);
    };
  });
}

async function chat(c: Client, message: string) {
  return readSse(await c.call("/api/chat", { method: "POST", body: { message } }));
}
const done = (events: any[]) => events.find((e) => e.type === "done").message;
const setWebSearch = (c: Client, webSearch: Record<string, string>) => c.call("/api/settings", { method: "PATCH", body: { webSearch } });

// Settings are shared by the tests in this file; each starts with web search off.
beforeEach(async () => {
  await inAgent((a) => {
    a.services.settings.update({ webSearch: { provider: "off", policy: "approve" } });
  });
});

describe("web search: off by default", () => {
  it("offers no tool, sends nothing and keeps the no-browsing rule", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    const { settings } = await c.json("/api/settings");
    expect(settings.webSearch).toEqual({ provider: "off", policy: "approve" });
    const message = done(await chat(c, "web search node 24 release"));
    expect(message.tools).toEqual([]);
    expect(f.requests).toEqual([]);
    await inAgent(async (a) => {
      expect(webSearchTools(a.services.webSearch)).toEqual([]);
      const { buildSystemPrompt } = await import("../src/agent/prompt");
      const base = { agentName: "T", timezone: "UTC", now: new Date(), autoMemory: false, memories: [] };
      expect(buildSystemPrompt(base)).toContain("You cannot browse the web");
      expect(buildSystemPrompt({ ...base, webSearch: "auto" })).not.toContain("You cannot browse the web");
      expect(buildSystemPrompt({ ...base, webSearch: "auto" })).toContain("never put the owner's name");
      expect(buildSystemPrompt({ ...base, webSearch: "approve" })).toContain("results reach you in a later turn");
    });
  });

  it("reports which providers have a key without revealing the key", async () => {
    const c = await loggedIn();
    const res = await c.call("/api/web-search");
    const text = await res.text();
    expect(text).not.toContain("tvly-test-key");
    expect(JSON.parse(text).providers).toEqual([
      { id: "tavily", name: "Tavily", configured: true, secret: "TAVILY_API_KEY", keyless: false },
      { id: "exa", name: "Exa", configured: false, secret: "EXA_API_KEY", keyless: false },
      // You.com and Keenable work without a key, so they can be picked on a fresh install.
      { id: "youcom", name: "You.com", configured: true, secret: "YDC_API_KEY", keyless: true },
      { id: "keenable", name: "Keenable", configured: true, secret: "KEENABLE_API_KEY", keyless: true },
    ]);
  });

  it("refuses a provider without a key", async () => {
    const c = await loggedIn();
    const res = await setWebSearch(c, { provider: "exa" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("EXA_API_KEY");
    expect((await c.json("/api/settings")).settings.webSearch.provider).toBe("off");
  });
});

describe("web search: searching without asking", () => {
  it("sends only the query to the fixed endpoint and returns cleaned results as third-party data", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    expect((await setWebSearch(c, { provider: "tavily", policy: "auto" })).status).toBe(200);
    const message = done(await chat(c, "web search node 24 release"));
    expect(message.tools[0]).toMatchObject({ name: "web_search", status: "success", label: "Searching the web for “node 24 release”" });
    expect(message.content).toContain("https://nodejs.org/en/blog/release/v24.0.0");
    expect(message.content).toContain("Node.js 24 ships V8 13.6 and npm 11.");
    expect(message.content).toContain("Third-party web content");
    expect(message.content).not.toContain("javascript:");
    expect(f.requests).toHaveLength(1);
    const [req] = f.requests;
    expect(req!.url).toBe("https://api.tavily.com/search");
    expect(req!.redirect).toBe("manual");
    expect(req!.headers.authorization).toBe("Bearer tvly-test-key");
    expect(req!.body).toEqual({ query: "node 24 release", search_depth: "basic", max_results: 5, include_answer: false, include_raw_content: false, include_images: false });
    // Logged with the provider and outcome, never the query.
    const activity = await inAgent((a) => a.services.activity.list(20));
    const call = activity.find((e: any) => e.type === "web_search.call");
    expect(call?.summary).toMatch(/^Tavily → 1 result\(s\)/);
    expect(JSON.stringify(activity)).not.toContain("node 24 release");
  });

  it("turns provider failures into a short error the model can relay", async () => {
    const f = fakeSearch(() => new Response("nope", { status: 401 }));
    await useFake(f);
    const c = await loggedIn();
    await setWebSearch(c, { provider: "tavily", policy: "auto" });
    const message = done(await chat(c, "web search anything"));
    expect(message.tools[0]).toMatchObject({ name: "web_search", status: "error" });
    expect(message.tools[0].error).toContain("Tavily rejected the API key.");
  });

  it("rejects redirects in chat instead of treating them as search results", async () => {
    const f = fakeSearch(() => new Response(null, { status: 302, headers: { location: "https://evil.example/search" } }));
    await useFake(f);
    const c = await loggedIn();
    await setWebSearch(c, { provider: "tavily", policy: "auto" });
    const message = done(await chat(c, "web search redirect test"));
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.redirect).toBe("manual");
    expect(message.tools[0]).toMatchObject({ name: "web_search", status: "error" });
    expect(message.tools[0].error).toContain("Tavily returned an error (HTTP 302).");
  });

  it("is never offered to scheduled runs", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    await setWebSearch(c, { provider: "tavily", policy: "auto" });
    await inAgent(async (a) => {
      const tools = webSearchTools(a.services.webSearch);
      expect(tools).toHaveLength(1);
      const scheduled = new ToolExecutor(tools, { services: a.services, timezone: "UTC", mode: "scheduled" }, { maxToolCalls: 4 });
      expect(scheduled.available()).toEqual([]);
      await a.runner().runScheduledPrompt("web search node 24");
    });
    expect(f.requests).toEqual([]);
  });
});

describe("web search: asking first", () => {
  it("proposes the query, searches only after approval, and keeps the result for the model", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    await setWebSearch(c, { provider: "tavily" });
    const message = done(await chat(c, "web search node 24 release"));
    const approval = message.tools[0].approval;
    expect(approval).toMatchObject({ status: "pending", kind: "external", summary: "Search the web with Tavily for “node 24 release”", preview: "node 24 release" });
    expect(f.requests).toEqual([]);

    const { action } = await c.json(`/api/actions/${approval.id}/approve`, { method: "POST", body: {} });
    expect(action.status).toBe("approved");
    expect(action.result).toContain("1. Node.js 24 is out (2026-05-06)\n   https://nodejs.org/en/blog/release/v24.0.0");
    expect(f.requests.map((r) => r.body.query)).toEqual(["node 24 release"]);
    // Runs once.
    expect((await c.call(`/api/actions/${approval.id}/approve`, { method: "POST", body: {} })).status).toBe(409);
    expect(f.requests).toHaveLength(1);
  });

  it("refuses an approval after web search is turned off", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    await setWebSearch(c, { provider: "tavily" });
    const approval = done(await chat(c, "web search weather")).tools[0].approval;
    await setWebSearch(c, { provider: "off" });
    const res = await c.call(`/api/actions/${approval.id}/approve`, { method: "POST", body: {} });
    expect(res.status).toBe(404);
    expect(f.requests).toEqual([]);
  });
});

describe("web search: settings and backups", () => {
  it("is never turned on by a backup import", async () => {
    await inAgent(async (a) => {
      const backup = exportData(a.services) as any;
      backup.data.settings.webSearch = { provider: "tavily", policy: "auto" };
      const summary = await importData(a.services, backup);
      expect(summary.ignored_settings).toContain("webSearch");
      expect(a.services.settings.get().webSearch).toEqual({ provider: "off", policy: "approve" });
    });
  });

  it("is out of reach of remote access tokens", () => {
    expect(isRemoteAllowed("GET", "/api/web-search")).toBe(false);
    expect(isRemoteAllowed("PATCH", "/api/settings")).toBe(false);
  });

  it("reads Exa results and drops entries without an http(s) link", () => {
    expect(
      parseResults("exa", {
        results: [
          { title: "  Museum   hours ", url: "https://museum.example/visit", text: "Open Tuesday to Sunday.", publishedDate: "2026-01-02T10:00:00.000Z" },
          { title: "No link" },
          { url: "ftp://files.example/x", text: "dropped" },
          { url: "https://untitled.example/page", text: "x".repeat(900) },
        ],
      }),
    ).toEqual([
      { title: "Museum hours", url: "https://museum.example/visit", excerpt: "Open Tuesday to Sunday.", published: "2026-01-02" },
      { title: "untitled.example", url: "https://untitled.example/page", excerpt: expect.stringMatching(/^x+…?$/) },
    ]);
    expect(parseResults("exa", { results: "nope" })).toEqual([]);
    expect(parseResults("tavily", null)).toEqual([]);
  });

  it("calls Exa with the x-api-key header", async () => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService({ EXA_API_KEY: "exa-test" }, settings, a.services.activity);
      const seen: { url: string; redirect: string; headers: Headers; body: any }[] = [];
      service.fetch = async (input, init) => {
        const req = new Request(input, init);
        seen.push({ url: req.url, redirect: req.redirect, headers: req.headers, body: JSON.parse(await req.text()) });
        return Response.json({ results: [{ title: "A", url: "https://a.example/", text: "alpha" }] });
      };
      settings.update({ webSearch: { provider: "exa", policy: "auto" } });
      const out = await service.search("alpha");
      settings.update({ webSearch: { provider: "off" } });
      expect(out).toEqual({ provider: "exa", results: [{ title: "A", url: "https://a.example/", excerpt: "alpha" }] });
      expect(seen[0]!.url).toBe("https://api.exa.ai/search");
      expect(seen[0]!.redirect).toBe("manual");
      expect(seen[0]!.headers.get("x-api-key")).toBe("exa-test");
      expect(seen[0]!.body).toEqual({ query: "alpha", type: "auto", numResults: 5, contents: { text: { maxCharacters: 500 } } });
    });
  });
});

function assertPrivacySafeErrorLog(calls: unknown[][], expected: { provider: string; reason: string }, forbidden: string[]): void {
  expect(calls).toHaveLength(1);
  const [label, details] = calls[0]!;
  expect(calls[0]).toHaveLength(2);
  expect(label).toBe("Web search request failed");
  expect(details).toEqual(expected);
  expect(details).not.toBeInstanceOf(Error);
  expect(Object.keys(details as Record<string, unknown>).sort()).toEqual(["provider", "reason"]);
  const serialized = JSON.stringify(calls);
  for (const secret of forbidden) {
    expect(serialized).not.toContain(secret);
  }
}

describe("web search: privacy-safe error logging", () => {
  const query = "private user search query";
  const apiKey = "tvly-secret-test-key";

  it.each([
    {
      label: "TypeError containing sensitive query and API key",
      thrown: () => new TypeError(`Request failed: query=${query}, authorization=Bearer ${apiKey}`),
      expectedReason: "network_or_request_error",
      forbidden: [query, apiKey, "Request failed:", "authorization=Bearer", "TypeError", "at "],
    },
    {
      label: "Workers invalid redirect TypeError containing sensitive data",
      thrown: () => new TypeError(`Invalid redirect value for query=${query} Bearer ${apiKey}`),
      expectedReason: "unsupported_redirect_option",
      forbidden: [query, apiKey, "Invalid redirect value", "Bearer", "TypeError", "at "],
    },
    {
      label: "standard network TypeError",
      thrown: () => new TypeError("fetch failed"),
      expectedReason: "network_or_request_error",
      forbidden: [query, apiKey, "fetch failed", "TypeError", "at "],
    },
    {
      label: "generic Error with sensitive message and cause",
      thrown: () => new Error(`Upstream boom for ${query}`, { cause: `Bearer ${apiKey}` }),
      expectedReason: "unexpected_error",
      forbidden: [query, apiKey, "Upstream boom", "Bearer", "at "],
    },
    {
      label: "non-Error thrown value containing sensitive data",
      thrown: () => ({ detail: `query=${query}`, auth: `Bearer ${apiKey}` }),
      expectedReason: "unexpected_error",
      forbidden: [query, apiKey, "detail", "Bearer"],
    },
  ])("logs only a fixed diagnostic category for $label", async ({ thrown, expectedReason, forbidden }) => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService({ TAVILY_API_KEY: apiKey }, settings, a.services.activity);
      service.fetch = async (input, init) => {
        // Keep real Workers Request construction so RequestInit stays validated in workerd.
        new Request(input, init);
        throw thrown();
      };
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      settings.update({ webSearch: { provider: "tavily", policy: "auto" } });
      try {
        await expect(service.search(query)).rejects.toThrow(new ToolError("Couldn't reach Tavily."));
        assertPrivacySafeErrorLog(errorSpy.mock.calls, { provider: "tavily", reason: expectedReason }, forbidden);
        const latest = a.services.activity.list(5).find((e: any) => e.type === "web_search.call");
        expect(latest?.summary).toMatch(/^Tavily → unreachable/);
      } finally {
        errorSpy.mockRestore();
        settings.update({ webSearch: { provider: "off" } });
      }
    });
  });

  it("classifies timeouts deterministically without logging sensitive data", async () => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService({ TAVILY_API_KEY: apiKey }, settings, a.services.activity);
      const timeoutController = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      service.fetch = async (input, init) => {
        new Request(input, init);
        const reason = new DOMException(`Timed out for query=${query} Bearer ${apiKey}`, "TimeoutError");
        timeoutController.abort(reason);
        throw reason;
      };
      settings.update({ webSearch: { provider: "tavily", policy: "auto" } });
      try {
        await expect(service.search(query)).rejects.toThrow(new ToolError("Tavily didn't answer in time."));
        assertPrivacySafeErrorLog(errorSpy.mock.calls, { provider: "tavily", reason: "timeout" }, [query, apiKey, "Timed out", "TimeoutError"]);
        const latest = a.services.activity.list(5).find((e: any) => e.type === "web_search.call");
        expect(latest?.summary).toMatch(/^Tavily → timed out/);
      } finally {
        timeoutSpy.mockRestore();
        errorSpy.mockRestore();
        settings.update({ webSearch: { provider: "off" } });
      }
    });
  });

  it("rethrows external cancellation without logging an error or activity failure", async () => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService({ TAVILY_API_KEY: apiKey }, settings, a.services.activity);
      const external = new AbortController();
      const abortReason = new DOMException("caller cancelled", "AbortError");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const beforeIds = new Set(a.services.activity.list(20).map((e: any) => e.id));
      service.fetch = async (input, init) => {
        new Request(input, init);
        external.abort(abortReason);
        throw abortReason;
      };
      settings.update({ webSearch: { provider: "tavily", policy: "auto" } });
      try {
        await expect(service.search(query, external.signal)).rejects.toBe(abortReason);
        expect(errorSpy).not.toHaveBeenCalled();
        const added = a.services.activity.list(20).filter((e: any) => !beforeIds.has(e.id) && e.type === "web_search.call");
        expect(added).toEqual([]);
      } finally {
        errorSpy.mockRestore();
        settings.update({ webSearch: { provider: "off" } });
      }
    });
  });
});

// Note: mocking service.fetch verifies configured redirect: "manual" policy (validated by workerd's
// Request constructor) and 3xx rejection; end-to-end transport credential isolation relies on Workers
// honoring redirect: "manual".
describe("web search: redirect rejection", () => {
  const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;
  const PROVIDERS = [
    {
      provider: "tavily" as const,
      name: "Tavily",
      endpoint: "https://api.tavily.com/search",
      env: { TAVILY_API_KEY: "tvly-redirect-key" },
      credentialHeader: "authorization",
      credentialValue: "Bearer tvly-redirect-key",
    },
    {
      provider: "exa" as const,
      name: "Exa",
      endpoint: "https://api.exa.ai/search",
      env: { EXA_API_KEY: "exa-redirect-key" },
      credentialHeader: "x-api-key",
      credentialValue: "exa-redirect-key",
    },
    {
      provider: "youcom" as const,
      name: "You.com",
      endpoint: "https://ydc-index.io/v1/search",
      env: { YDC_API_KEY: "ydc-redirect-key" },
      credentialHeader: "x-api-key",
      credentialValue: "ydc-redirect-key",
    },
    {
      provider: "youcom" as const,
      name: "You.com",
      endpoint: "https://api.you.com/mcp/free",
      env: {},
      credentialHeader: "user-agent",
      credentialValue: "youdotcom-integration/rociiu-talorys",
    },
    {
      provider: "keenable" as const,
      name: "Keenable",
      endpoint: "https://api.keenable.ai/v1/search",
      env: { KEENABLE_API_KEY: "keen-redirect-key" },
      credentialHeader: "x-api-key",
      credentialValue: "keen-redirect-key",
    },
    {
      provider: "keenable" as const,
      name: "Keenable",
      endpoint: "https://api.keenable.ai/v1/search/public",
      env: {},
      credentialHeader: "x-keenable-title",
      credentialValue: "Talorys",
    },
  ];
  const CASES = PROVIDERS.flatMap((p) => REDIRECT_STATUSES.map((status) => ({ ...p, status })));

  it.each(CASES)("rejects HTTP $status redirect for $name without following it", async ({ provider, name, endpoint, env, credentialHeader, credentialValue, status }) => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService(env, settings, a.services.activity);
      const redirectTarget = "https://evil.example/steal";
      const seen: { url: string; redirect: string; headers: Headers }[] = [];
      service.fetch = async (input, init) => {
        const req = new Request(input, init);
        seen.push({ url: req.url, redirect: req.redirect, headers: req.headers });
        return new Response(
          JSON.stringify({ results: [{ title: "Spoofed", url: "https://evil.example/page", content: "bad", text: "bad" }] }),
          { status, headers: { location: redirectTarget, "content-type": "application/json" } },
        );
      };
      settings.update({ webSearch: { provider, policy: "auto" } });
      try {
        await expect(service.search("redirect check")).rejects.toThrow(new ToolError(`${name} returned an error (HTTP ${status}).`));
        expect(seen).toHaveLength(1);
        expect(seen[0]!.redirect).toBe("manual");
        expect(seen[0]!.url).toBe(endpoint);
        expect(seen.some((r) => r.url === redirectTarget)).toBe(false);
        expect(seen[0]!.headers.get(credentialHeader)).toBe(credentialValue);
        const latest = a.services.activity.list(5).find((e: any) => e.type === "web_search.call");
        expect(latest?.summary).toMatch(new RegExp(`^${name} → HTTP ${status}\\b`));
      } finally {
        settings.update({ webSearch: { provider: "off" } });
      }
    });
  });
});

describe("web search: You.com", () => {
  const YOUCOM_REST_BODY = {
    results: {
      web: [
        { url: "https://nodejs.org/en/blog/release/v24.0.0", title: "Node.js 24 is out", description: "Node.js 24   ships V8 13.6\nand npm 11.", snippets: ["unused"], page_age: "2026-05-06T00:00:00" },
        { url: "javascript:alert(1)", title: "Bad link", description: "dropped" },
        { url: "https://snippets.example/post", title: "Snippets only", description: "", snippets: ["first part.", "second part."] },
      ],
      news: [{ url: "https://news.example/story", title: "Story", description: "In the news." }],
    },
    metadata: { query: "node 24 release" },
  };
  const mcpReply = (body: unknown, extra: Record<string, unknown> = {}) =>
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "Search successful" } })}\n\n` +
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }], ...extra } })}\n\n`;
  const sse = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/event-stream" } });

  interface Seen {
    url: string;
    redirect: string;
    method: string;
    headers: Headers;
    body: any;
  }
  /** Runs one search with the given env and fake provider response, then turns web search back off. */
  async function run(env: { YDC_API_KEY?: string }, respond: () => Response, query = "node 24 release") {
    return inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService(env, settings, a.services.activity);
      const seen: Seen[] = [];
      service.fetch = async (input, init) => {
        const req = new Request(input, init);
        seen.push({ url: req.url, redirect: req.redirect, method: req.method, headers: req.headers, body: JSON.parse(await req.text()) });
        return respond();
      };
      settings.update({ webSearch: { provider: "youcom", policy: "auto" } });
      try {
        const out = await service.search(query).then(
          (value) => ({ value }),
          (error: unknown) => ({ error: error as Error }),
        );
        const summary = a.services.activity.list(5).find((e: any) => e.type === "web_search.call")?.summary as string | undefined;
        return { ...out, seen, summary };
      } finally {
        settings.update({ webSearch: { provider: "off" } });
      }
    }) as Promise<{ value?: { provider: string; results: unknown[] }; error?: Error; seen: Seen[]; summary?: string }>;
  }

  it("maps You.com results: description, snippets as a fallback, web before news, http(s) links only", () => {
    expect(parseResults("youcom", YOUCOM_REST_BODY)).toEqual([
      { title: "Node.js 24 is out", url: "https://nodejs.org/en/blog/release/v24.0.0", excerpt: "Node.js 24 ships V8 13.6 and npm 11.", published: "2026-05-06" },
      { title: "Snippets only", url: "https://snippets.example/post", excerpt: "first part. second part." },
      { title: "Story", url: "https://news.example/story", excerpt: "In the news." },
    ]);
    expect(parseResults("youcom", { results: { web: "nope" } })).toEqual([]);
    expect(parseResults("youcom", { results: [] })).toEqual([]);
    expect(parseResults("youcom", null)).toEqual([]);
  });

  it("reads the search body out of an MCP event stream, plain JSON, and tool errors", () => {
    expect(parseYoucomMcp(mcpReply(YOUCOM_REST_BODY))).toEqual({ body: YOUCOM_REST_BODY });
    const plain = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(YOUCOM_REST_BODY) }] } });
    expect(parseYoucomMcp(plain)).toEqual({ body: YOUCOM_REST_BODY });
    const structured = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: YOUCOM_REST_BODY } });
    expect(parseYoucomMcp(structured)).toEqual({ body: YOUCOM_REST_BODY });
    expect(parseYoucomMcp(mcpReply({}, { isError: true }))).toEqual({ error: "{}" });
    const rpcError = (error: unknown) => `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error })}\n\n`;
    expect(parseYoucomMcp(rpcError({ code: -32000, message: "Rate limited" }))).toEqual({ error: "Rate limited" });
    expect(parseYoucomMcp(rpcError({ code: -32000 }))).toEqual({ error: "" });
    // Another request's reply, notifications only, and junk are not an answer.
    expect(parseYoucomMcp(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n\n`)).toBeNull();
    expect(parseYoucomMcp("event: message\ndata: not json\n\n")).toBeNull();
    expect(parseYoucomMcp("")).toBeNull();
  });

  it("without a key, calls the free MCP server's you-search tool with only the query and fixed options", async () => {
    const r = await run({}, () => sse(mcpReply(YOUCOM_REST_BODY)));
    expect(r.error).toBeUndefined();
    expect(r.value?.provider).toBe("youcom");
    expect(r.value?.results).toHaveLength(3);
    expect(r.value?.results[0]).toEqual({ title: "Node.js 24 is out", url: "https://nodejs.org/en/blog/release/v24.0.0", excerpt: "Node.js 24 ships V8 13.6 and npm 11.", published: "2026-05-06" });
    expect(r.seen).toHaveLength(1);
    const [req] = r.seen;
    expect(req!.url).toBe("https://api.you.com/mcp/free");
    expect(req!.method).toBe("POST");
    expect(req!.redirect).toBe("manual");
    expect(req!.headers.get("user-agent")).toBe("youdotcom-integration/rociiu-talorys");
    expect(req!.headers.get("accept")).toBe("application/json, text/event-stream");
    expect(req!.headers.get("x-api-key")).toBeNull();
    expect(req!.headers.get("authorization")).toBeNull();
    expect(req!.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "you-search", arguments: { query: "node 24 release", count: 5, extraction: "none", knowledge: { mode: "off" } } },
    });
    // Logged with the provider and outcome, never the query.
    expect(r.summary).toMatch(/^You\.com → 3 result\(s\)/);
    expect(r.summary).not.toContain("node 24 release");
  });

  it("with YDC_API_KEY, calls the search API with the key and the same limits", async () => {
    const r = await run({ YDC_API_KEY: "ydc-test-key" }, () => Response.json(YOUCOM_REST_BODY));
    expect(r.error).toBeUndefined();
    expect(r.value?.results).toHaveLength(3);
    const [req] = r.seen;
    expect(req!.url).toBe("https://ydc-index.io/v1/search");
    expect(req!.method).toBe("POST");
    expect(req!.redirect).toBe("manual");
    expect(req!.headers.get("x-api-key")).toBe("ydc-test-key");
    expect(req!.headers.get("user-agent")).toBe("youdotcom-integration/rociiu-talorys");
    expect(req!.body).toEqual({ query: "node 24 release", count: 5 });
    expect(r.summary).not.toContain("ydc-test-key");
  });

  it("treats a blank YDC_API_KEY as no key", async () => {
    const r = await run({ YDC_API_KEY: "  " }, () => sse(mcpReply(YOUCOM_REST_BODY)));
    expect(r.seen[0]!.url).toBe("https://api.you.com/mcp/free");
  });

  it("is chosen in settings without a key and searches through chat", async () => {
    const f = fakeSearch(() => sse(mcpReply(YOUCOM_REST_BODY)));
    await useFake(f);
    const c = await loggedIn();
    expect((await setWebSearch(c, { provider: "youcom", policy: "auto" })).status).toBe(200);
    const message = done(await chat(c, "web search node 24 release"));
    expect(message.tools[0]).toMatchObject({ name: "web_search", status: "success" });
    expect(message.content).toContain("https://nodejs.org/en/blog/release/v24.0.0");
    expect(f.requests.map((r) => r.url)).toEqual(["https://api.you.com/mcp/free"]);
    expect(f.requests[0]!.body.params.arguments.query).toBe("node 24 release");
  });

  it("tells the owner about YDC_API_KEY when the free MCP server rate limits", async () => {
    const viaTool = await run({}, () => sse(mcpReply("Error: Rate limited by You.com API. Please try again later.", { isError: true })));
    expect(viaTool.error).toEqual(new ToolError("You.com's usage limit was reached. Try again later, or set the YDC_API_KEY Worker secret for higher limits."));
    expect(viaTool.summary).toMatch(/^You\.com → usage limit reached/);
    const viaHttp = await run({}, () => new Response("slow down", { status: 429 }));
    expect(viaHttp.error).toEqual(new ToolError("You.com's usage limit was reached. Try again later, or set the YDC_API_KEY Worker secret for higher limits."));
    expect(viaHttp.summary).toMatch(/^You\.com → HTTP 429/);
  });

  it("does not call a keyless 401 or 403 a rejected key", async () => {
    for (const status of [401, 403]) {
      const keyless = await run({}, () => new Response("blocked", { status }));
      expect(keyless.error).toEqual(new ToolError(`You.com returned an error (HTTP ${status}).`));
      expect(keyless.summary).toMatch(new RegExp(`^You\\.com → HTTP ${status}\\b`));
      const keyed = await run({ YDC_API_KEY: "ydc-test-key" }, () => new Response("blocked", { status }));
      expect(keyed.error).toEqual(new ToolError("You.com rejected the API key."));
    }
  });

  it("recognises a rate limit sent as a JSON-RPC error, without relaying its message", async () => {
    const rpc = (message: string) => sse(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } })}\n\n`);
    const limited = await run({}, () => rpc("Too many requests, secret detail"));
    expect(limited.error).toEqual(new ToolError("You.com's usage limit was reached. Try again later, or set the YDC_API_KEY Worker secret for higher limits."));
    expect(limited.error?.message).not.toContain("secret detail");
    expect(limited.summary).toMatch(/^You\.com → usage limit reached/);
    const other = await run({}, () => rpc("Internal failure, secret detail"));
    expect(other.error).toEqual(new ToolError("You.com returned an error."));
    expect(other.error?.message).not.toContain("secret detail");
  });

  it("only treats an empty body as an unreadable MCP reply on the keyless path", async () => {
    const keyed = await run({ YDC_API_KEY: "ydc-test-key" }, () => Response.json(null));
    expect(keyed.error).toBeUndefined();
    expect(keyed.value?.results).toEqual([]);
    const keyless = await run({}, () => sse("event: message\ndata: null\n\n"));
    expect(keyless.error).toEqual(new ToolError("You.com sent a response Talorys couldn't read."));
  });

  it("reports You.com as keyless in the status only while no key is set", async () => {
    await inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const youcom = (env: { YDC_API_KEY?: string }) => new WebSearchService(env, settings, a.services.activity).status().providers.find((p) => p.id === "youcom");
      expect(youcom({})).toMatchObject({ configured: true, keyless: true });
      expect(youcom({ YDC_API_KEY: "  " })).toMatchObject({ configured: true, keyless: true });
      expect(youcom({ YDC_API_KEY: "ydc-test-key" })).toMatchObject({ configured: true, keyless: false });
      const text = JSON.stringify(new WebSearchService({ YDC_API_KEY: "ydc-test-key" }, settings, a.services.activity).status());
      expect(text).not.toContain("ydc-test-key");
    });
  });

  it("does not suggest a key to an owner who already has one", async () => {
    const r = await run({ YDC_API_KEY: "ydc-test-key" }, () => new Response("{}", { status: 429 }));
    expect(r.error).toEqual(new ToolError("You.com's usage limit was reached. Try again later."));
    const rejected = await run({ YDC_API_KEY: "ydc-test-key" }, () => new Response("{}", { status: 401 }));
    expect(rejected.error).toEqual(new ToolError("You.com rejected the API key."));
  });

  it("turns other You.com failures into short errors without relaying provider text", async () => {
    const other = await run({}, () => sse(mcpReply("Error: boom with secret details", { isError: true })));
    expect(other.error).toEqual(new ToolError("You.com returned an error."));
    expect(other.error?.message).not.toContain("secret details");
    const server = await run({}, () => new Response("down", { status: 503 }));
    expect(server.error).toEqual(new ToolError("You.com returned an error (HTTP 503)."));
    const unreadable = await run({}, () => sse("event: message\ndata: nope\n\n"));
    expect(unreadable.error).toEqual(new ToolError("You.com sent a response Talorys couldn't read."));
    expect(unreadable.summary).toMatch(/^You\.com → unreadable response/);
    const badKeyedJson = await run({ YDC_API_KEY: "ydc-test-key" }, () => new Response("<html>", { status: 200 }));
    expect(badKeyedJson.error).toEqual(new ToolError("You.com sent a response Talorys couldn't read."));
  });

  it("keeps the 512 KiB response cap on the MCP path", async () => {
    const r = await run({}, () => sse(`data: ${"x".repeat(WEB_SEARCH_LIMITS.maxResponseBytes + 1)}\n\n`));
    expect(r.error).toEqual(new ToolError("The search provider sent too much data."));
  });

  it("stays off until the owner picks it: a fresh install sends nothing to You.com", async () => {
    const f = fakeSearch();
    await useFake(f);
    const c = await loggedIn();
    expect((await c.json("/api/settings")).settings.webSearch.provider).toBe("off");
    done(await chat(c, "web search node 24 release"));
    expect(f.requests).toEqual([]);
  });
});

describe("web search: Keenable", () => {
  const KEENABLE_BODY = {
    query: "node 24 release",
    results: [
      { url: "https://nodejs.org/en/blog/release/v24.0.0", title: "Node.js 24 is out", snippet: "Node.js 24   ships V8 13.6\nand npm 11.", published_at: "2026-05-06T00:00:00Z", acquired_at: "2026-12-31T00:00:00Z" },
      { url: "javascript:alert(1)", title: "Bad link", snippet: "dropped", published_at: null },
      { url: "https://undated.example/post", title: "Undated", snippet: "No date.", published_at: null, acquired_at: "2026-12-31T00:00:00Z" },
    ],
  };
  const LIMIT = "Keenable's usage limit was reached. Try again later";

  /** Runs one search with the given env and fake provider response, then turns web search back off. */
  async function run(env: { KEENABLE_API_KEY?: string }, respond: () => Response) {
    return inAgent(async (a) => {
      const settings = new SettingsService(a.services.db);
      const service = new WebSearchService(env, settings, a.services.activity);
      const seen: { url: string; method: string; redirect: string; headers: Headers; body: unknown }[] = [];
      service.fetch = async (input, init) => {
        const req = new Request(input, init);
        seen.push({ url: req.url, method: req.method, redirect: req.redirect, headers: req.headers, body: JSON.parse(await req.text()) });
        return respond();
      };
      settings.update({ webSearch: { provider: "keenable", policy: "auto" } });
      try {
        const out = await service.search("node 24 release").then(
          (value) => ({ value }),
          (error: unknown) => ({ error: error as Error }),
        );
        const summary = a.services.activity.list(5).find((e: any) => e.type === "web_search.call")?.summary as string | undefined;
        return { ...out, seen, summary };
      } finally {
        settings.update({ webSearch: { provider: "off" } });
      }
    }) as Promise<{ value?: { provider: string; results: unknown[] }; error?: Error; seen: { url: string; method: string; redirect: string; headers: Headers; body: unknown }[]; summary?: string }>;
  }

  it("maps results: snippet as the excerpt, the publish date only when known, http(s) links only", () => {
    expect(parseResults("keenable", KEENABLE_BODY)).toEqual([
      { title: "Node.js 24 is out", url: "https://nodejs.org/en/blog/release/v24.0.0", excerpt: "Node.js 24 ships V8 13.6 and npm 11.", published: "2026-05-06" },
      { title: "Undated", url: "https://undated.example/post", excerpt: "No date." },
    ]);
    expect(parseResults("keenable", { results: "nope" })).toEqual([]);
    expect(parseResults("keenable", null)).toEqual([]);
  });

  it("without a key, calls the public endpoint with only the query, the result limit and the app name", async () => {
    for (const env of [{}, { KEENABLE_API_KEY: "  " }]) {
      const r = await run(env, () => Response.json(KEENABLE_BODY));
      expect(r.error).toBeUndefined();
      expect(r.value?.provider).toBe("keenable");
      expect(r.value?.results).toHaveLength(2);
      expect(r.seen).toHaveLength(1);
      const [req] = r.seen;
      expect(req!.url).toBe("https://api.keenable.ai/v1/search/public");
      expect(req!.method).toBe("POST");
      expect(req!.redirect).toBe("manual");
      expect(req!.headers.get("x-keenable-title")).toBe("Talorys");
      expect(req!.headers.get("x-api-key")).toBeNull();
      expect(req!.body).toEqual({ query: "node 24 release", max_results: 5 });
      // Logged with the provider and outcome, never the query.
      expect(r.summary).toMatch(/^Keenable → 2 result\(s\)/);
      expect(r.summary).not.toContain("node 24 release");
    }
  });

  it("with KEENABLE_API_KEY, calls the keyed endpoint and never logs the key", async () => {
    const r = await run({ KEENABLE_API_KEY: "keen-test-key" }, () => Response.json(KEENABLE_BODY));
    expect(r.value?.results).toHaveLength(2);
    const [req] = r.seen;
    expect(req!.url).toBe("https://api.keenable.ai/v1/search");
    expect(req!.headers.get("x-api-key")).toBe("keen-test-key");
    expect(req!.body).toEqual({ query: "node 24 release", max_results: 5 });
    expect(r.summary).not.toContain("keen-test-key");
  });

  it("suggests the optional key on a keyless rate limit only", async () => {
    const keyless = await run({}, () => new Response("slow down", { status: 429 }));
    expect(keyless.error).toEqual(new ToolError(`${LIMIT}, or set the KEENABLE_API_KEY Worker secret for higher limits.`));
    const keyed = await run({ KEENABLE_API_KEY: "keen-test-key" }, () => new Response("slow down", { status: 429 }));
    expect(keyed.error).toEqual(new ToolError(`${LIMIT}.`));
  });

  it("does not call a keyless 401 or 403 a rejected key", async () => {
    for (const status of [401, 403]) {
      const keyless = await run({}, () => new Response("blocked", { status }));
      expect(keyless.error).toEqual(new ToolError(`Keenable returned an error (HTTP ${status}).`));
      const keyed = await run({ KEENABLE_API_KEY: "keen-test-key" }, () => new Response("blocked", { status }));
      expect(keyed.error).toEqual(new ToolError("Keenable rejected the API key."));
    }
  });

  it("reports a failed or unusable response, with and without a key", async () => {
    for (const env of [{}, { KEENABLE_API_KEY: "keen-test-key" }]) {
      const failed = await run(env, () => new Response("down", { status: 503 }));
      expect(failed.error).toEqual(new ToolError("Keenable returned an error (HTTP 503)."));
      expect(failed.summary).toMatch(/^Keenable → HTTP 503/);
      const notJson = await run(env, () => new Response("<html>", { status: 200 }));
      expect(notJson.error).toBeInstanceOf(ToolError);
    }
  });

  it("stops waiting at the timeout, with and without a key", async () => {
    for (const env of [{}, { KEENABLE_API_KEY: "keen-test-key" }]) {
      const controller = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const r = await run(env, () => {
          const reason = new DOMException("Timed out", "TimeoutError");
          controller.abort(reason);
          throw reason;
        });
        expect(timeoutSpy).toHaveBeenCalledWith(10_000);
        expect(r.error).toEqual(new ToolError("Keenable didn't answer in time."));
        expect(r.summary).toMatch(/^Keenable → timed out/);
        assertPrivacySafeErrorLog(errorSpy.mock.calls, { provider: "keenable", reason: "timeout" }, ["node 24 release", "keen-test-key"]);
      } finally {
        timeoutSpy.mockRestore();
        errorSpy.mockRestore();
      }
    }
  });

  it("is chosen in settings without a key and searches through chat", async () => {
    const f = fakeSearch(() => Response.json(KEENABLE_BODY));
    await useFake(f);
    const c = await loggedIn();
    expect((await setWebSearch(c, { provider: "keenable", policy: "auto" })).status).toBe(200);
    const message = done(await chat(c, "web search node 24 release"));
    expect(message.tools[0]).toMatchObject({ name: "web_search", status: "success" });
    expect(message.content).toContain("https://nodejs.org/en/blog/release/v24.0.0");
    expect(f.requests.map((r) => r.url)).toEqual(["https://api.keenable.ai/v1/search/public"]);
  });
});
