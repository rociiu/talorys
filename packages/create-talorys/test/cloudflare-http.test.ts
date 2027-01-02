import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { authHeaders, credentials, requestJson } from "../src/cloudflare-http";
import { Wrangler } from "../src/wrangler";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it.each([
  [{ type: "api_token", token: "example" }, { authorization: "Bearer example" }],
  [{ type: "oauth", token: "example" }, { authorization: "Bearer example" }],
  [{ type: "api_key", key: "example", email: "test@example.org" }, { "x-auth-key": "example", "x-auth-email": "test@example.org" }],
] as const)("uses only the headers for the credential Wrangler selected (case %#)", async (value, headers) => {
  expect(authHeaders(credentials(value))).toEqual(headers);
  const wrangler = new Wrangler(async () => ({ code: 0, stderr: "", stdout: "Warning\n" + JSON.stringify(value) }));
  wrangler.accountId = "one";
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true,
    result: { name: "app", id: "abc", subdomain: { enabled: false, previews_enabled: false } } }));
  expect(await wrangler.privateWorker("app")).toBe("abc");
  expect(spy.mock.calls[0]?.[1]?.headers).toMatchObject(headers);
});

it("rejects invalid formats and never prints Wrangler output or retries failed refresh", async () => {
  for (const value of [null, {}, { type: "oauth", token: "bad\nvalue" }, { type: "api_key", key: "value" },
    { type: "other", token: "value" }, { type: "api_token", token: 1 }]) expect(() => credentials(value)).toThrow(/unsupported/);
  const exec = vi.fn(async () => ({ code: 1, stderr: "expired private-value", stdout: "private-value" }));
  const wrangler = new Wrangler(exec);
  wrangler.accountId = "one";
  await expect(wrangler.privateWorker("app")).rejects.toThrow(/^Unable to obtain Cloudflare credentials\.$/);
  expect(exec).toHaveBeenCalledTimes(1);
});

it.each([401, 403])("sanitizes HTTP %i and skips mutation retries", async status => {
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("private-value", { status }));
  await expect(requestJson("https://example.org", { method: "POST" })).rejects.toThrow(`Cloudflare refused the Worker request (HTTP ${status}).`);
  expect(spy).toHaveBeenCalledTimes(1);
});

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  return address.port;
}

it("uses direct and local CONNECT proxy paths, respects bypass and refuses redirects", async ({ onTestFinished }) => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) vi.stubEnv(key, undefined);
  let redirects = 0, tunnels = 0;
  const server = createServer((req, res) => {
    if (req.url === "/slow") return;
    if (req.url === "/redirect") return res.writeHead(302, { location: "/leak" }).end();
    if (req.url === "/leak") redirects++;
    res.end('{"ok":true}');
  });
  const port = await listen(server);
  const proxy = createServer((_, res) => { tunnels++; res.end('{"ok":true}'); });
  proxy.on("connect", (_, client, head) => {
    tunnels++;
    const upstream = connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on("close", () => upstream.destroy());
  });
  const url = `http://127.0.0.1:${port}`;
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
  onTestFinished(() => { proxy.close(); server.close(); });
  expect((await requestJson(url, {})).data).toEqual({ ok: true });
  for (const key of ["HTTP_PROXY", "http_proxy"]) {
    vi.stubEnv(key, proxyUrl);
    await requestJson(url, {});
    vi.stubEnv(key, undefined);
  }
  expect(tunnels).toBe(2);
  vi.stubEnv("HTTP_PROXY", proxyUrl);
  for (const key of ["NO_PROXY", "no_proxy"]) {
    vi.stubEnv(key, `127.0.0.1:${port}`);
    await requestJson(url, {});
    vi.stubEnv(key, undefined);
  }
  expect(tunnels).toBe(2);
  vi.stubEnv("NO_PROXY", "*");
  await expect(requestJson(url + "/redirect", { headers: { authorization: "Bearer dummy" } })).rejects.toThrow("Cannot confirm");
  expect(redirects).toBe(0);
  await expect(requestJson(url + "/slow", {}, 50)).rejects.toThrow("Cannot confirm");
  await expect(requestJson(url, { signal: AbortSignal.abort() })).rejects.toThrow("Cannot confirm");
  vi.stubEnv("HTTPS_PROXY", "invalid://user:private-value@localhost");
  await expect(requestJson(url, {})).rejects.toThrow(/^Cannot confirm Worker privacy\.$/);
});

it.each(["https_proxy", "HTTPS_PROXY", "HTTP_PROXY"])("sends CONNECT through %s and keeps API credentials inside TLS", async (key) => {
  for (const name of ["http_proxy", "HTTP_PROXY", "HTTPS_PROXY", "https_proxy", "no_proxy", "NO_PROXY"]) vi.stubEnv(name, undefined);
  let seen = 0;
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    seen++;
    expect(req.url).toBe("example.invalid:443");
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers["x-auth-key"]).toBeUndefined();
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  onTestFinished(() => { proxy.close(); });
  vi.stubEnv(key, `http://127.0.0.1:${await listen(proxy)}`);
  await expect(requestJson("https://example.invalid/", { headers: { authorization: "Bearer example" } }, 2000)).rejects.toThrow("Cannot confirm");
  expect(seen).toBe(1);
});

it("retries a transient deployment lookup once and never replays a write", async () => {
  const failure = { code: 1, stderr: "fetch failed", stdout: "" };
  const exec = vi.fn(async () => failure).mockResolvedValueOnce(failure).mockResolvedValueOnce({ code: 0, stderr: "", stdout: '[{"id":"deploy"}]' });
  const wrangler = new Wrangler(exec);
  expect(await wrangler.hasDeployment("app")).toBe(true);
  expect(exec).toHaveBeenCalledTimes(2);
  await expect(wrangler.hasDeployment("app")).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(4);
  await expect(wrangler.deployWorker("test.jsonc")).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(5);
});
