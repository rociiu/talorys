// Verifies the distributable CLI works outside the monorepo:
//  1. npm pack create-talorys
//  2. install the tarball into an empty temp project
//  3. run the installed `create-talorys` binary (--help, --version, full non-interactive install)
// Cloudflare is simulated by test/fake-wrangler.mjs; the deployed site by a local HTTP stub.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "talorys-pack-"));
// Windows refuses to spawn npm.cmd without a shell (Node's CVE-2024-27980 fix): run npm's JS entry with node instead.
const npm = (args, opts) =>
  process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], opts)
    : execFileSync("npm", args, { ...opts, shell: process.platform === "win32" });

try {
  if (!existsSync(join(pkgDir, "templates/version.json")) || !existsSync(join(pkgDir, "dist/cli.js"))) {
    npm(["run", "build"], { cwd: pkgDir, stdio: "inherit" });
  }
  console.log("• npm pack");
  const packOut = npm(["pack", "--json", "--pack-destination", work], { cwd: pkgDir, encoding: "utf8" });
  const [info] = JSON.parse(packOut);
  const tarball = join(work, info.filename);
  const files = info.files.map((f) => f.path);
  assert.ok(files.includes("dist/cli.js"), "tarball contains the CLI");
  assert.ok(files.includes("templates/agent/worker.js"), "tarball contains the Worker bundle");
  assert.ok(files.includes("templates/web/dist/index.html"), "tarball contains the frontend");
  assert.ok(files.some((f) => f.startsWith("templates/web/functions/api/")), "tarball contains the Pages Function");
  assert.ok(!files.some((f) => f.includes(".dev.vars") || f.startsWith("src/") || f.startsWith("test/")), "no sources, tests or dev secrets");
  console.log(`  ${info.filename}: ${files.length} files, ${(info.size / 1024 / 1024).toFixed(2)} MB`);

  console.log("• Installing tarball into an empty project");
  const project = join(work, "consumer");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "consumer", private: true }));
  npm(["install", "--no-audit", "--no-fund", "--silent", tarball], { cwd: project, stdio: "inherit" });
  const shim = join(project, "node_modules/.bin", process.platform === "win32" ? "create-talorys.cmd" : "create-talorys");
  assert.ok(existsSync(shim), "bin linked");
  // Run the installed CLI through node: Windows .cmd shims cannot be spawned without a shell.
  const cli = join(project, "node_modules/create-talorys/dist/cli.js");

  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /npx create-talorys@latest/);
  const version = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version);

  console.log("• Bundled Wrangler resolves");
  const wranglerVersion = spawnSync(process.execPath, [join(project, "node_modules/wrangler/bin/wrangler.js"), "--version"], { encoding: "utf8" });
  assert.equal(wranglerVersion.status, 0, wranglerVersion.stderr);

  console.log("• Full non-interactive install against a simulated Cloudflare account");
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/") return res.end("<!doctype html><title>Talorys</title>");
    if (path === "/api/auth/session") return json(200, { authenticated: false, configured: true });
    if (path === "/api/tasks") return json(401, { error: { code: "UNAUTHORIZED" } });
    if (path === "/api/health") return json(200, { ok: true, storage: "ok", schema_version: 1, configured: { password: true, session_secret: true } });
    json(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let tunnels = 0;
  const proxy = createServer();
  proxy.on("connect", (req, client, head) => {
    assert.equal(req.url, new URL(origin).host);
    assert.equal(req.headers.authorization, undefined);
    tunnels++;
    const upstream = connect(server.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on("close", () => upstream.destroy());
  });
  await new Promise(r => proxy.listen(0, "127.0.0.1", r));
  proxy.unref();
  server.unref();
  const statePath = join(work, "cf-state.json");
  const run = (args, binary = cli, authType = "api_token") =>
    new Promise((resolve) => {
      const child = (async () => {
        const { spawn } = await import("node:child_process");
        const p = spawn(process.execPath, ["--import", pathToFileURL(join(pkgDir, "test/fake-worker-api.mjs")).href, binary, ...args], {
          cwd: work,
          env: {
            ...process.env,
            TALORYS_WRANGLER_BIN: join(pkgDir, "test/fake-wrangler.mjs"),
            FAKE_CF_STATE: statePath,
            FAKE_AUTH_TYPE: authType,
            http_proxy: `http://127.0.0.1:${proxy.address().port}`,
            no_proxy: authType === "api_key" ? "" : "127.0.0.1",
            NO_PROXY: "",
            TALORYS_OWNER_PASSWORD: "packaged-Test-password-1",
            TALORYS_TEST_VERIFY_ORIGIN: origin,
            CI: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (out += d));
        p.on("close", (code) => resolve({ code, out }));
      })();
      void child;
    });
  const first = await run(["--yes", "--dir", "my-agent"]);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Talorys is ready/);
  assert.doesNotMatch(first.out, /packaged-Test-password-1/);
  const manifest = JSON.parse(readFileSync(join(work, "my-agent/talorys.json"), "utf8"));
  assert.equal(manifest.status, "deployed");
  assert.equal(manifest.files, undefined);
  assert.match(manifest.public_url, /^https:\/\/talorys-[a-z0-9]{8}-web\.pages\.dev$/);

  console.log("• Repeated install is idempotent");
  const second = await run(["--yes", "--dir", "my-agent"], cli, "oauth");
  assert.equal(second.code, 0, second.out);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(Object.keys(state.pages.acc1).length, 1);
  assert.equal(state.calls.filter((c) => c.key === "secret bulk").length, 1);
  assert.ok(!state.calls.some((c) => c.key.startsWith("r2 ")));

  console.log("• Plain update stays without Files; enable files adds R2; later update preserves it");
  const plainUpdate = await run(["update", "--yes", "--dir", "my-agent"], cli, "api_key");
  assert.equal(plainUpdate.code, 0, plainUpdate.out);
  assert.ok(tunnels > 0, "packaged health verification used the local proxy");
  assert.ok(!JSON.parse(readFileSync(statePath, "utf8")).calls.some((c) => c.key.startsWith("r2 ")));

  const enable = await run(["enable", "files", "--yes", "--accept-r2-billing", "--dir", "my-agent"]);
  assert.equal(enable.code, 0, enable.out);
  const enabled = JSON.parse(readFileSync(join(work, "my-agent/talorys.json"), "utf8"));
  assert.equal(enabled.installation_id, manifest.installation_id);
  assert.equal(enabled.files.provisioned, true);

  const upgrade = await run(["update", "--yes", "--dir", "my-agent"]);
  assert.equal(upgrade.code, 0, upgrade.out);
  const upgraded = JSON.parse(readFileSync(join(work, "my-agent/talorys.json"), "utf8"));
  assert.deepEqual(upgraded.files, enabled.files);
  const deployed = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(deployed.workers.acc1[manifest.worker_name].r2_buckets, [
    { binding: "FILES", bucket_name: upgraded.files.bucket_name },
  ]);
  assert.equal(deployed.calls.filter((c) => c.key === "secret bulk").length, 1);

  console.log("• status command");
  const status = await run(["status", "--dir", "my-agent"]);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /Installation\s+[a-z0-9]{8}/);
  if (process.argv.includes("--upgrades")) {
    const { localUpgrade } = await import("../../../tests/smoke/local-upgrade.mjs");
    for (const version of ["0.6.0", "0.5.0", "0.1.8", "0.1.7"]) {
      const previous = join(work, version);
      mkdirSync(previous);
      writeFileSync(join(previous, "package.json"), '{"private":true}');
      npm(["install", "--omit=dev", "--no-audit", "--no-fund", "create-talorys@" + version], { cwd: previous, stdio: "inherit" });
      const old = join(previous, "node_modules/create-talorys");
      const dir = join(previous, "installation");
      const initial = await run(["--yes", "--dir", dir], join(old, "dist/cli.js"));
      assert.equal(initial.code, 0, initial.out);
      const read = () => JSON.parse(readFileSync(join(dir, "talorys.json"), "utf8"));
      const before = read();
      assert.equal(before.deployment_version, version);
      const snapshot = () => JSON.parse(readFileSync(statePath, "utf8"));
      const original = snapshot();
      const worker = original.workers.acc1[before.worker_name];
      for (let i = 0; i < 2; i++) {
        const result = await run(["update", "--yes", "--dir", dir]);
        assert.equal(result.code, 0, result.out);
        const after = read();
        for (const key of ["account_id", "worker_name", "installation_id", "pages_project_name", "public_url", "agent_name", "timezone", "semantic"]) {
          assert.equal(after[key], before[key], key);
        }
        const current = snapshot();
        assert.deepEqual(Object.keys(current.workers.acc1), Object.keys(original.workers.acc1));
        assert.deepEqual(Object.keys(current.pages.acc1), Object.keys(original.pages.acc1));
        const deployedWorker = current.workers.acc1[before.worker_name];
        assert.equal(after.worker_id, worker.id);
        assert.equal(after.pages_project_id, original.pages.acc1[before.pages_project_name].id);
        assert.equal(deployedWorker.preview_urls, false);
        assert.equal(deployedWorker.workers_dev, false);
        assert.deepEqual(deployedWorker.migrations, worker.migrations);
        for (const [key, secret] of Object.entries(worker.secrets)) assert.deepEqual(deployedWorker.secrets[key], secret);
      }
      await localUpgrade(version, join(old, "templates/agent/worker.js"), join(dir, "agent/worker.js"), version === "0.5.0");
    }
  }
  proxy.close();
  server.close();
  console.log("✓ Packaged CLI works outside the monorepo");
} finally {
  rmSync(work, { recursive: true, force: true });
}
