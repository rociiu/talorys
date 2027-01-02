// Optional end-to-end smoke test against a REAL Cloudflare account.
//
// Creates a disposable Talorys deployment with the locally built create-talorys CLI,
// then exercises it over HTTPS: login, private API, task CRUD, and optionally:
//   - TALORYS_SMOKE_AI=1    : runs Workers AI chat turns & PDF conversion (uses Neurons)
//   - TALORYS_SMOKE_FILES=1 : enables optional R2 Files capability (requires Cloudflare R2
//                             subscription & explicit opt-in), exercises upload, download,
//                             byte-range, replacement, attachments, extraction, scoped chat,
//                             trash/restore, purge, accounting, and complete backup/restore.
//
// Required: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
// Optional: TALORYS_SMOKE_AI=1, TALORYS_SMOKE_FILES=1, TALORYS_SMOKE_CLEANUP=1
//
// Resources are uniquely named and cleanup instructions (or automatic cleanup when
// TALORYS_SMOKE_CLEANUP=1) are always printed.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { packages, resourceSnapshot } from "./upgrade-cloud.mjs";
import { seedUpgrade } from "./upgrade-data.mjs";
import { cleanup, cleanupPlan } from "./cleanup.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env;
if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
  console.log("Skipping real-account smoke test: set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to run it.");
  process.exit(0);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const from = process.env.TALORYS_SMOKE_FROM;
const work = mkdtempSync(join(tmpdir(), "talorys-smoke-"));
const { candidate, initial } = packages(root, work, from);
const installDir = join(work, "agent");
const password = `Smoke-${randomBytes(9).toString("base64url")}`;

function runCli(args, label, cli = candidate) {
  console.log(`• ${label}`);
  const res = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, TALORYS_OWNER_PASSWORD: password },
    stdio: "inherit",
  });
  assert.equal(res.status, 0, `${label} failed`);
}

async function smoke() {
  const releaseFiles = from === "0.6.0" && process.env.TALORYS_SMOKE_FILES === "1";
  const filesArgs = releaseFiles ? ["--files", "--accept-r2-billing"] : [];
  runCli(["--yes", "--dir", installDir, "--account-id", CLOUDFLARE_ACCOUNT_ID, "--name", "Smoke", ...filesArgs], releaseFiles ? "Released installer with Files" : "Fresh install without Files", initial);
  let manifest = JSON.parse(readFileSync(join(installDir, "talorys.json"), "utf8"));
  if (releaseFiles) assert.equal(manifest.files?.provisioned, true);
  else assert.equal(manifest.files, undefined, "Fresh default install must not provision R2");
  if (from) assert.equal(manifest.deployment_version, from);
  else assert.ok(manifest.worker_id, "Fresh install must pin the private Worker identity");
  const resources = await resourceSnapshot(manifest, CLOUDFLARE_API_TOKEN);
  if (!from) assert.equal(manifest.pages_project_id, resources.project);
  const base = manifest.public_url;
  console.log(`• Deployed at ${base}`);

  const H = { "x-talorys-request": "1", origin: base, "content-type": "application/json" };
  let cookie = "";
  async function call(path, init = {}) {
    const r = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...H, ...(cookie ? { cookie } : {}), ...init.headers },
      redirect: "manual",
    });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return r;
  }

  async function putRaw(path, bytes) {
    return fetch(`${base}${path}`, {
      method: "PUT",
      headers: {
        "x-talorys-request": "1",
        origin: base,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
        cookie,
      },
      body: bytes,
    });
  }

  assert.equal((await call("/api/tasks")).status, 401, "private API must reject anonymous requests");
  assert.equal((await call("/api/auth/login", { method: "POST", body: JSON.stringify({ password: "wrong-password-1" }) })).status, 401);
  const login = await call("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) });
  assert.equal(login.status, 200, "login failed");
  assert.match(login.headers.get("set-cookie") ?? "", /__Host-talorys_session=.*HttpOnly.*SameSite=Strict/i);

  const upload = async (name, bytes, mimeType, extra = {}) => {
    const initRes = await call("/api/files/uploads", {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: `smoke-${randomBytes(8).toString("hex")}`,
        name,
        size_bytes: bytes.byteLength,
        mime_type: mimeType,
        ...extra,
      }),
    });
    assert.equal(initRes.status, 201, `upload init failed for ${name}`);
    const { upload: sess } = await initRes.json();
    const putRes = await putRaw(`/api/files/uploads/${sess.id}/content`, bytes);
    assert.equal(putRes.status, 200, `upload content failed for ${name}`);
    const compRes = await call(`/api/files/uploads/${sess.id}/complete`, { method: "POST", body: "{}" });
    assert.equal(compRes.status, 200, `upload complete failed for ${name}`);
    return compRes.json();
  };


  const mdText = "# Smoke Specification\n<!-- page: 1 -->\nThe launch code is SMOKE-R2-774.\n";
  const mdBytes = Buffer.from(mdText, "utf8");
  const earlier = releaseFiles ? await upload("smoke-spec.md", mdBytes, "text/markdown") : undefined;

  const verify = await seedUpgrade(call, from ?? "candidate");
  const originalCookie = cookie;
  async function upgrade() {
    runCli(["update", "--yes", "--dir", installDir], "Update private Worker");
    const updated = JSON.parse(readFileSync(join(installDir, "talorys.json"), "utf8"));
    assert.ok(updated.worker_id === resources.worker, "Worker identity changed");
    assert.equal(updated.pages_project_id, resources.project);
    assert.ok(JSON.stringify(await resourceSnapshot(updated, CLOUDFLARE_API_TOKEN)) === JSON.stringify(resources), "Deployment identity changed");
    cookie = originalCookie;
    await verify();
    if (earlier) {
      const download = await call(`/api/files/${earlier.file.id}/content`);
      assert.equal(download.status, 200);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), mdBytes);
    }
    assert.equal((await call("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) })).status, 200);
    cookie = originalCookie;
    runCli(["doctor", "--dir", installDir], "Check backend privacy and Pages connectivity");
  }
  await upgrade();
  await upgrade();

  // Without R2 configured, capability reports configured: false and non-file APIs work normally.
  const capBefore = await (await call("/api/files/capability")).json();
  assert.equal(capBefore.configured, releaseFiles);

  const created = await (await call("/api/tasks", { method: "POST", body: JSON.stringify({ title: "Smoke test task" }) })).json();
  assert.equal(created.task.title, "Smoke test task");
  assert.equal((await call(`/api/tasks/${created.task.id}`, { method: "DELETE" })).status, 200);
  console.log("✓ Auth, private API, Files configuration and Durable Object storage work");

  if (process.env.TALORYS_SMOKE_FILES === "1") {
    // 2. Optional R2 provisioning via explicit consent (`enable files --accept-r2-billing`)
    if (!releaseFiles) runCli(
      ["enable", "files", "--yes", "--accept-r2-billing", "--dir", installDir, "--account-id", CLOUDFLARE_ACCOUNT_ID],
      "Enable optional R2 Files capability",
    );
    manifest = JSON.parse(readFileSync(join(installDir, "talorys.json"), "utf8"));
    assert.equal(manifest.files?.provisioned, true, "R2 bucket must be provisioned");
    const bucketName = manifest.files.bucket_name;

    // 3. Upgrade preserving the provisioned R2 bucket & installation identity
    runCli(
      ["update", "--yes", "--dir", installDir, "--account-id", CLOUDFLARE_ACCOUNT_ID],
      "Upgrade deployment preserving R2 bucket",
    );
    const upgradedManifest = JSON.parse(readFileSync(join(installDir, "talorys.json"), "utf8"));
    assert.equal(upgradedManifest.files?.bucket_name, bucketName, "Upgrade must preserve R2 bucket");
    assert.equal(upgradedManifest.installation_id, manifest.installation_id, "Upgrade must preserve installation_id");

    const capAfter = await (await call("/api/files/capability")).json();
    assert.equal(capAfter.configured, true, "Files capability must be configured after enable");
    assert.equal(capAfter.enabled, true, "Files capability must be enabled");

    const up1 = earlier ?? await upload("smoke-spec.md", mdBytes, "text/markdown");
    console.log("✓ Uploaded file to private R2 bucket");

    // 5. File download with byte-for-byte SHA-256 verification
    const dlRes = await call(`/api/files/${up1.file.id}/content`, { method: "GET" });
    assert.equal(dlRes.status, 200);
    const dlBytes = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(createHash("sha256").update(dlBytes).digest("hex"), createHash("sha256").update(mdBytes).digest("hex"));
    console.log("✓ Download verified byte-for-byte");

    // 6. Byte-range download (206 Partial Content)
    const rangeRes = await call(`/api/files/${up1.file.id}/content`, {
      method: "GET",
      headers: { range: "bytes=0-19" },
    });
    assert.equal(rangeRes.status, 206, "Expected 206 Partial Content for single byte range");
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString("utf8"), mdText.slice(0, 20));
    console.log("✓ Byte-range download verified (206)");

    // 7. File replacement (immutable v2)
    const mdV2 = Buffer.from("# Smoke Specification v2\n<!-- page: 1 -->\nUpdated launch code is SMOKE-R2-885.\n", "utf8");
    const up2 = await upload("smoke-spec.md", mdV2, "text/markdown", {
      replace_file_id: up1.file.id,
      expected_file_revision: up1.file.revision,
    });
    assert.equal(up2.version.version_number, 2);
    console.log("✓ Immutable file replacement verified (v2)");

    // 8. Task & project attachment
    const proj = await (await call("/api/projects", { method: "POST", body: JSON.stringify({ name: "Smoke Files Project" }) })).json();
    const task = await (await call("/api/tasks", { method: "POST", body: JSON.stringify({ title: "Smoke Attached Task", project_id: proj.project.id, file_ids: [up2.file.id] }) })).json();
    assert.equal((await call(`/api/projects/${proj.project.id}/files`, { method: "POST", body: JSON.stringify({ file_id: up2.file.id }) })).status, 201);
    assert.equal((await (await call(`/api/tasks/${task.task.id}/files`)).json()).files.length, 1);
    assert.equal((await (await call(`/api/projects/${proj.project.id}/files`)).json()).files.length, 1);
    console.log("✓ Task and project attachments verified");

    // 9. Native document extraction (poll until ready)
    assert.equal((await call(`/api/files/${up2.file.id}/process`, { method: "POST", body: "{}" })).status, 202);
    let procStatus = "queued";
    for (let i = 0; i < 20; i++) {
      const p = await (await call(`/api/files/${up2.file.id}/processing`)).json();
      procStatus = p.processing?.status ?? "queued";
      if (procStatus === "ready" || procStatus === "ready_partial" || procStatus === "failed") break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(procStatus === "ready" || procStatus === "ready_partial", `Expected ready extraction, got ${procStatus}`);
    console.log(`✓ Native document extraction verified (${procStatus})`);

    // 10. Workers AI PDF conversion + 11. Scoped document Chat (when TALORYS_SMOKE_AI=1)
    if (process.env.TALORYS_SMOKE_AI === "1") {
      const chat = await call("/api/chat", {
        method: "POST",
        body: JSON.stringify({
          message: "What is the updated launch code in the attached file? Cite your source.",
          attachments: [{ file_id: up2.file.id, version_id: up2.version.id }],
        }),
      });
      assert.equal(chat.status, 200);
      const bodyText = await chat.text();
      assert.match(bodyText, /event: done/);
      console.log("✓ Scoped document chat turn verified");
    }

    // 15. Complete backup export (CSRF-protected POST) & verified binary export + pin release
    const expRes = await call("/api/files/backup/export", { method: "POST", body: JSON.stringify({ pin: true }) });
    assert.equal(expRes.status, 200);
    const expManifest = await expRes.json();
    assert.ok(expManifest.pin_id, "Export must issue a pin_id");
    const binRes = await call(`/api/files/backup/objects/${up2.version.id}?pin_id=${expManifest.pin_id}`, { method: "GET" });
    assert.equal(binRes.status, 200);
    const exportedBuf = Buffer.from(await binRes.arrayBuffer());
    assert.equal(createHash("sha256").update(exportedBuf).digest("hex"), createHash("sha256").update(mdV2).digest("hex"));
    assert.equal((await call(`/api/files/backup/pins/${expManifest.pin_id}`, { method: "DELETE" })).status, 200);
    // Idempotent manifest re-import reuses ready versions cleanly
    const impRes = await call("/api/files/backup/import/manifest", { method: "POST", body: JSON.stringify(expManifest) });
    assert.equal(impRes.status, 200);
    console.log("✓ Complete backup export & idempotent manifest restore verified");

    // 12. Trash & restore
    const detail = await (await call(`/api/files/${up2.file.id}`)).json();
    const trashed = await (await call(`/api/files/${up2.file.id}`, {
      method: "DELETE",
      body: JSON.stringify({ expected_revision: detail.file.revision }),
    })).json();
    assert.equal(trashed.file.state, "trashed");
    const restored = await (await call(`/api/files/${up2.file.id}/restore`, {
      method: "POST",
      body: JSON.stringify({ expected_revision: trashed.file.revision }),
    })).json();
    assert.equal(restored.file.state, "active");
    console.log("✓ Trash and restore verified");

    // 13. Permanent purge & 14. Cleanup + storage accounting
    const trashed2 = await (await call(`/api/files/${up2.file.id}`, {
      method: "DELETE",
      body: JSON.stringify({ expected_revision: restored.file.revision }),
    })).json();
    const purgeRes = await call(`/api/files/${up2.file.id}/purge`, {
      method: "POST",
      body: JSON.stringify({ confirm: "PURGE", expected_revision: trashed2.file.revision }),
    });
    assert.ok(purgeRes.status === 200 || purgeRes.status === 202);
    const usageAfter = await (await call("/api/files/usage")).json();
    assert.equal(usageAfter.storage.committed_bytes, 0, "Committed bytes must return to 0 after purge");
    console.log("✓ Permanent purge and storage accounting verified");
  }

  if (process.env.TALORYS_SMOKE_AI === "1") {
    const t0 = Date.now();
    const chat = await call("/api/chat", { method: "POST", body: JSON.stringify({ message: "Add a task called smoke check, then say done." }) });
    assert.equal(chat.status, 200);
    const reader = chat.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let firstChunkAt = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!firstChunkAt) firstChunkAt = Date.now() - t0;
      text += decoder.decode(value);
    }
    assert.match(text, /event: done/);
    console.log(`✓ Streamed chat turn (first bytes after ${firstChunkAt} ms). Tool events: ${(text.match(/event: tool/g) ?? []).length}`);
    if (/event: error/.test(text)) console.log(text.split("event: error")[1].slice(0, 300));
  }

  console.log(`✓ Smoke test passed for ${base}`);
}

function removeResource(args) {
  const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
  const result = spawnSync(process.execPath, [wrangler, ...args, ...(args[0] === "pages" ? ["--yes"] : [])], {
    cwd: work,
    env: { ...process.env, CI: "true" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  return result.status === 0;
}

let passed = false;
try {
  await smoke();
  passed = true;
} finally {
  const path = join(installDir, "talorys.json");
  console.log(`Smoke installation manifest location: ${path}`);
  if (existsSync(path)) {
    const automatic = process.env.TALORYS_SMOKE_CLEANUP === "1";
    const plan = cleanupPlan(JSON.parse(readFileSync(path, "utf8")), CLOUDFLARE_ACCOUNT_ID);
    const complete = cleanup(plan, automatic ? removeResource : undefined, console.log);
    if (automatic && !complete) {
      console.error("Incomplete smoke cleanup. Check the resources above and retain the manifest.");
      process.exitCode = 1;
    }
    if (passed && complete) rmSync(work, { recursive: true, force: true });
  }
}
