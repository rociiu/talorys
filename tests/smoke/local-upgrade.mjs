// Run the real prebuilt Worker modules in workerd with a persistent, local SQLite namespace.
import { createRequire } from "node:module";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes, pbkdf2Sync, createECDH } from "node:crypto";
import assert from "node:assert/strict";
import { seedUpgrade } from "./upgrade-data.mjs";
const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler/package.json"))("miniflare");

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
  const base = "https://example.org";
  let cookie = "", mf;
  async function start(path) {
    await mf?.dispose();
    mf = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{
      name: config.name, modules: [{ type: "ESModule", path: resolve("worker.js"), contents: readFileSync(path, "utf8") }],
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      r2Buckets: version === "0.6.0" ? { FILES: "local-files" } : {},
      bindings, durableObjects: { TalorysAgent: { className: "TalorysAgent", useSQLite: true } },
      outboundService: () => new Response(null, { status: 503 }),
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
    let fileId;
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
      fileId = (await (await call(path + "/complete", { method: "POST", body: "{}" })).json()).file.id;
    }
    for (let i = 0; i < 2; i++) {
      await start(candidate);
      await verify();
      const remote = await mf.dispatchFetch(base + "/api/tasks", { headers: { authorization: "Bearer " + token.token } });
      assert.equal(remote.status, 200);
      await remote.text();
      const push = await local("push", "GET");
      assert.equal(push.public_key, bindings.VAPID_PUBLIC_KEY);
      assert.ok(push.devices.some(d => d.id === device.id));
      if (fileId) {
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
