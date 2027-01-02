// Run the real prebuilt Worker modules in workerd with a persistent, local SQLite namespace.
import { createRequire } from "node:module";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHmac, randomBytes, pbkdf2Sync, createECDH } from "node:crypto";
import assert from "node:assert/strict";
import { seedUpgrade } from "./upgrade-data.mjs";
const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.url)("miniflare");

export async function localUpgrade(version, oldBundle, candidate, override = false) {
  const store = mkdtempSync(join(tmpdir(), "talorys-sqlite-"));
  const salt = randomBytes(16);
  const password = "Test-owner-" + randomBytes(12).toString("hex");
  const hash = pbkdf2Sync(password, salt, 100000, 32, "sha256");
  const config = JSON.parse(readFileSync(new URL(`../../packages/create-talorys/test/fixtures/${version}/agent/wrangler.jsonc`, import.meta.url), "utf8").replace(/^\/\/.*\n/, ""));
  const vapid = createECDH("prime256v1");
  vapid.generateKeys();
  const bindings = {
    VAPID_PUBLIC_KEY: vapid.getPublicKey().toString("base64url"),
    VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString("base64url"),
    ...config.vars, SESSION_SECRET: randomBytes(32).toString("hex"),
    OWNER_PASSWORD_HASH: `pbkdf2-sha256$100000$${salt.toString("base64url")}$${hash.toString("base64url")}`,
  };
  const mcpToken = randomBytes(24).toString("hex");
  let authenticated = false;
  if (version !== "0.1.7") bindings.MCP_CREDENTIAL_KEY = randomBytes(32).toString("base64url");
  if (["0.5.0", "0.6.0"].includes(version)) bindings.EVENT_CREDENTIAL_KEY = randomBytes(32).toString("base64url");
  // Observe decrypted credentials only at an in-process fake endpoint.
  function outboundService(req) {
    const url = new URL(req.url);
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    if (url.hostname === "mcp.example.com" && req.headers.get("authorization") === "Bearer " + mcpToken) authenticated = true;
    return new Response(null, { status: 503 });
  }
  const base = "https://example.org";
  let cookie = "", mf;
  async function start(path) {
    await mf?.dispose();
    mf = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{
      name: config.name, modules: [{ type: "ESModule", path: resolve("worker.js"), contents: readFileSync(path, "utf8") }],
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      r2Buckets: version === "0.6.0" ? { FILES: "local-files" } : {},
      bindings, durableObjects: { TalorysAgent: { className: "TalorysAgent", useSQLite: true } },
      outboundService,
    }] }), resourcePersistencePath: store });
    await mf.ready;
  }
  const call = (path, init = {}) => mf.dispatchFetch(base + path, { ...init,
    headers: { origin: base, "x-talorys-request": "1", "content-type": "application/json", cookie, ...init.headers } });
  async function login(value) {
    const res = await call("/api/auth/login", { method: "POST", body: JSON.stringify({ password: value }) });
    assert.equal(res.status, 200, "Password failed");
    await res.text();
    return res.headers.get("set-cookie").split(";")[0];
  }
  try {
    await start(oldBundle);
    cookie = await login(password);
    const active = override ? password + "-Changed" : password;
    if (override) {
      const res = await call("/api/auth/password", { method: "POST", body: JSON.stringify({ current_password: password, new_password: active }) });
      assert.equal(res.status, 200);
      await res.text();
      cookie = await login(active);
    }
    const verify = await seedUpgrade(call, version);
    // A synthetic device and a read-only token, with outbound fetch disabled.
    const local = async (path, method, data) => {
      const res = await call("/api/" + path, { method, body: JSON.stringify(data) });
      assert.ok(res.ok, path + " failed with " + res.status);
      return res.json();
    };
    await local("remote/status", "PATCH", { enabled: true });
    const { token } = await local("remote/tokens", "POST", { name: "Upgrade check" });
    const deviceKey = createECDH("prime256v1");
    const { device } = await local("push/subscriptions", "POST", {
      endpoint: "https://fcm.googleapis.com/fcm/send/" + crypto.randomUUID(),
      keys: { p256dh: deviceKey.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    });
    const mcp = bindings.MCP_CREDENTIAL_KEY && await local("mcp/servers", "POST", {
      name: "Local MCP", url: "https://mcp.example.com/mcp", auth_type: "bearer", token: mcpToken,
    });
    const github = bindings.EVENT_CREDENTIAL_KEY && await local("events/sources", "POST", {
      name: "Local GitHub", source_type: "github",
    });
    const { automation } = await local("automations", "POST", {
      name: "Upgrade history", kind: "reminder", message: "Test", enabled: true, schedule: { type: "interval", minutes: 120 },
    });
    const { run } = await local("automations/" + automation.id + "/run", "POST", {});
    const settings = { demoMode: true, model: "@cf/meta/llama-3.1-8b-instruct", temperature: 0.2 };
    await local("settings", "PATCH", settings);
    const { conversation } = await local("conversations", "POST", { title: "Local messages" });
    const links = [];
    let fileId, attachment;
    const bytes = Buffer.from("Talorys upgrade test");
    if (version === "0.6.0") {
      const init = await call("/api/files/uploads", { method: "POST", body: JSON.stringify({
        name: "test.txt", size_bytes: bytes.length, mime_type: "text/plain", idempotency_key: "local-upgrade-123456",
      }) });
      assert.equal(init.status, 201);
      const { upload } = await init.json();
      const path = "/api/files/uploads/" + upload.id;
      const put = await call(path + "/content", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes });
      assert.equal(put.status, 200);
      await put.text();
      const { file, version: uploaded } = await local(path.slice(5) + "/complete", "POST", {});
      fileId = file.id;
      attachment = { file_id: fileId, version_id: uploaded.id };
      for (const [segment, key, data] of [["tasks", "task", { title: "Attachment" }], ["projects", "project", { name: "Attachment" }]]) {
        const entity = (await local(segment, "POST", data))[key];
        const endpoint = segment + "/" + entity.id + "/files";
        await local(endpoint, "POST", attachment);
        links.push([endpoint, (await local(endpoint)).files]);
      }
    }
    const convo = "conversations/" + conversation.id;
    const chat = await call("/api/chat", { method: "POST", body: JSON.stringify({
      conversation_id: conversation.id, message: "hello", ...(attachment && { attachments: [attachment] }),
    }) });
    assert.equal(chat.status, 200);
    await chat.text();
    const messages = (await local(convo)).messages;
    assert.ok(messages.some(m => m.role === "user") && messages.some(m => m.role === "assistant"));
    if (attachment) assert.ok(messages.some(m => m.attachments?.length));
    for (let i = 0; i < 2; i++) {
      await start(candidate);
      await verify();
      const preferences = (await local("settings")).settings;
      for (const [k, v] of Object.entries(settings)) assert.equal(preferences[k], v);
      const current = (await local("automations/" + automation.id)).automation;
      assert.deepEqual(current.schedule, automation.schedule);
      assert.equal(current.next_run, automation.next_run);
      assert.equal((await local("automations/" + automation.id + "/runs")).runs[0].id, run.id);
      const content = rows => rows.map(({ id, role, content, attachments }) => ({ id, role, content,
        files: attachments?.map(a => a.file_id) ?? [] }));
      assert.deepEqual(content((await local(convo)).messages), content(messages));
      if (mcp) {
        authenticated = false;
        await local("mcp/servers/" + mcp.server.id + "/connect", "POST", {});
        assert.ok(authenticated, "Saved MCP authorization was not presented");
      }
      if (github) {
        const body = JSON.stringify({ action: "opened", repository: { full_name: "owner/local" } });
        const res = await mf.dispatchFetch(base + "/api/events/ingest/" + github.source.id, {
          method: "POST", body, headers: { "content-type": "application/json", "x-github-event": "issues",
            "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": "sha256=" + createHmac("sha256", github.credential).update(body).digest("hex") },
        });
        assert.ok(res.ok, "Event signing key verification failed " + res.status);
        await res.text();
      }
      const remote = await mf.dispatchFetch(base + "/api/tasks", { headers: { authorization: "Bearer " + token.token } });
      assert.equal(remote.status, 200);
      await remote.text();
      const push = await local("push", "GET");
      assert.equal(push.public_key, bindings.VAPID_PUBLIC_KEY);
      assert.ok(push.devices.some(d => d.id === device.id));
      if (fileId) {
        for (const [endpoint, expected] of links) {
          assert.equal(expected.length, 1);
          assert.deepEqual((await local(endpoint)).files, expected);
        }
        const downloaded = await call("/api/files/" + fileId + "/content");
        assert.equal(downloaded.status, 200);
        assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
      }
      await login(active);
    }
    console.log(`✓ ${version} → candidate twice with persistent SQLite, original session and ${override ? "password override" : "original password"}`);
  } finally {
    await mf?.dispose();
    rmSync(store, { recursive: true, force: true });
  }
}
