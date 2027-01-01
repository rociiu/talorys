import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";
import { install } from "../src/install";
import { backupFilesCli, restoreFilesCli } from "../src/backup-files";
import { readManifest, writeManifest } from "../src/manifest";
import { filesBucketName } from "../src/config";
import { CliError } from "../src/errors";
import { fakeSite, makeSandbox, ScriptedUi, STRONG_PASSWORD } from "./helpers";

const FAST = { verifyTimeoutMs: 2000 };

function expectOptionalFilesNotice(ui: ScriptedUi) {
  const output = ui.log.join("\n");
  expect(output).toContain("payment method for R2 even on the free tier");
  expect(output).toContain("skip Files now and enable it later with `npx create-talorys@latest enable files`");
}

function freshAnswers() {
  return ["", STRONG_PASSWORD, STRONG_PASSWORD, true];
}

describe("installer: optional Files (R2) provisioning", () => {
  it("fresh installation without Files succeeds without R2 (interactive and non-interactive)", async () => {
    const sb1 = makeSandbox();
    const freshUi = new ScriptedUi(freshAnswers());
    const m1 = await install(
      { dir: sb1.dir, ...FAST },
      { ui: freshUi, wrangler: sb1.wrangler(), fetch: fakeSite(), templates: sb1.templates },
    );
    expectOptionalFilesNotice(freshUi);
    expect(m1.status).toBe("deployed");
    expect(m1.files).toBeUndefined();
    expect(sb1.state().calls.some((c) => c.key.startsWith("r2 "))).toBe(false);
    expect(sb1.state().workers.acc1![m1.worker_name]!.r2_buckets).toBeUndefined();
    expect(readFileSync(join(sb1.dir, "agent/wrangler.jsonc"), "utf8")).not.toContain("r2_buckets");
    expect(readFileSync(join(sb1.dir, "web/wrangler.jsonc"), "utf8")).not.toContain("r2_buckets");

    // Non-interactive without Files requires no R2 billing acknowledgment
    const sb2 = makeSandbox();
    const m2 = await install(
      { dir: sb2.dir, yes: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb2.wrangler(), fetch: fakeSite(), templates: sb2.templates },
    );
    expect(m2.status).toBe("deployed");
    expect(m2.files).toBeUndefined();
    expect(sb2.state().calls.some((c) => c.key.startsWith("r2 "))).toBe(false);

    // --no-files succeeds without R2 and remembers the choice
    const sb3 = makeSandbox();
    const m3 = await install(
      { dir: sb3.dir, yes: true, files: false, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb3.wrangler(), fetch: fakeSite(), templates: sb3.templates },
    );
    expect(m3.files).toBeUndefined();
    expect(m3.files_declined).toBe(true);
  });

  it.each(["install", "update"] as const)("requires Files opt-in separately from billing on %s", async (mode) => {
    const sb = makeSandbox();
    const deps = { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const opts = { dir: sb.dir, yes: true, password: STRONG_PASSWORD, ...FAST };
    if (mode === "update") await install(opts, deps);
    const before = readManifest(sb.dir);
    await expect(install({ ...opts, mode, acceptR2Billing: true }, deps)).rejects.toThrow(/with --files/);
    expect(sb.state().calls.some((c) => c.key.startsWith("r2 "))).toBe(false);
    expect(readManifest(sb.dir)).toEqual(before);
  });

  it("refuses unattended Files provisioning without --accept-r2-billing", async () => {
    const sb = makeSandbox();
    const err = await install(
      { dir: sb.dir, yes: true, files: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/acknowledging the Cloudflare R2 subscription/);
    expect((err as CliError).hint).toContain("--accept-r2-billing");
    expect(readManifest(sb.dir)).toBeNull();
    expect(sb.state().calls.some((c) => c.key === "r2 bucket create")).toBe(false);
  });

  it("provisions dedicated private R2 bucket on Worker only with --files --accept-r2-billing", async () => {
    const sb = makeSandbox();
    const ui = new ScriptedUi([], false);
    const manifest = await install(
      { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );

    const expectedBucket = filesBucketName(manifest.installation_id);
    expect(manifest.files?.enabled).toBe(true);
    expect(manifest.files?.provisioned).toBe(true);
    expect(manifest.files?.bucket_name).toBe(expectedBucket);
    expect(manifest.files?.acknowledged_at).toBeTruthy();
    expect(manifest.steps).toContain("r2-bucket");

    expectOptionalFilesNotice(ui);
    expect(ui.log.some((l) => l.includes("R2 subscription") && l.includes("cannot guarantee a zero Cloudflare bill"))).toBe(true);
    expect(ui.log.some((line) => line.includes("https://dash.cloudflare.com/?to=/:account/r2/overview"))).toBe(true);
    const state = sb.state();
    expect(state.r2?.acc1?.[expectedBucket]).toBeDefined();
    expect(state.workers.acc1![manifest.worker_name]!.r2_buckets).toEqual([
      { binding: "FILES", bucket_name: expectedBucket },
    ]);

    const agentCfg = readFileSync(join(sb.dir, "agent/wrangler.jsonc"), "utf8");
    const pagesCfg = readFileSync(join(sb.dir, "web/wrangler.jsonc"), "utf8");
    expect(agentCfg).toContain(`"binding": "FILES"`);
    expect(agentCfg).toContain(`"bucket_name": "${expectedBucket}"`);
    expect(pagesCfg).not.toContain("r2_buckets");
  });

  it("continues installation without Files when user declines billing acknowledgment on fresh --files", async () => {
    const sb = makeSandbox();
    // Answers: agent name "", password, confirm password, R2 billing confirm = false, deploy confirm = true
    const ui = new ScriptedUi(["", STRONG_PASSWORD, STRONG_PASSWORD, false, true]);
    const manifest = await install(
      { dir: sb.dir, files: true, ...FAST },
      { ui, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    expect(manifest.status).toBe("deployed");
    expect(manifest.files).toBeUndefined();
    expect(manifest.files_declined).toBe(true);
    expect(sb.state().calls.some((c) => c.key.startsWith("r2 "))).toBe(false);
    expect(ui.log.some((l) => /billing acknowledgment declined.*Continuing without Files/i.test(l))).toBe(true);
  });

  it.each(["r2 bucket info", "r2 bucket create"])("allows continuing without Files when %s fails with R2 permission denied during first-time setup", async (step) => {
    const sb = makeSandbox();
    sb.update((s) => {
      s.failNext[step] = "Permission denied: R2 is not enabled [code: 10001]";
    });
    // Answers: agent name "", password, confirm password, billing confirm = true, deploy confirm = true, continue without Files = true
    const ui = new ScriptedUi(["", STRONG_PASSWORD, STRONG_PASSWORD, true, true, true]);
    const manifest = await install(
      { dir: sb.dir, files: true, ...FAST },
      { ui, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    expect(manifest.status).toBe("deployed");
    expect(manifest.files).toBeUndefined();
    expect(sb.state().workers.acc1![manifest.worker_name]!.r2_buckets).toBeUndefined();
  });

  it("supports optional updates without Files, remembers declined choice, continues on declined billing or R2 denial, and enables later via enable files", async () => {
    const sb = makeSandbox();
    const deps = { wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const first = await install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(freshAnswers()) });
    expect(first.files).toBeUndefined();

    // 1. First interactive update defaults to Update without Files and remembers files_declined
    const updateUi = new ScriptedUi(["Update without Files"]);
    const u1 = await install({ dir: sb.dir, mode: "update", ...FAST }, { ...deps, ui: updateUi });
    expectOptionalFilesNotice(updateUi);
    expect(updateUi.log.join("\n")).toContain("Updating without Files. To enable it later");
    expect(u1.files).toBeUndefined();
    expect(u1.files_declined).toBe(true);

    // 2. Subsequent interactive update remembers the choice and only asks Confirm update?
    const u2Ui = new ScriptedUi([true]);
    const u2 = await install({ dir: sb.dir, mode: "update", ...FAST }, { ...deps, ui: u2Ui });
    expect(u2Ui.prompts).toEqual(["Confirm update?"]);
    expect(u2.files).toBeUndefined();

    // 3. Reset files_declined -> picking "Update with Files" then declining billing continues update without Files!
    writeManifest(sb.dir, { ...u2, files_declined: undefined });
    const u3Ui = new ScriptedUi(["Update with Files", false]);
    const u3 = await install({ dir: sb.dir, mode: "update", ...FAST }, { ...deps, ui: u3Ui });
    expect(u3.status).toBe("deployed");
    expect(u3.files).toBeUndefined();
    expect(u3.files_declined).toBe(true);

    // 4. R2 permission denied during optional update fallback still completes the core update without Files!
    writeManifest(sb.dir, { ...u3, files_declined: undefined });
    sb.update((s) => {
      s.failNext["r2 bucket create"] = "Permission denied: R2 is not enabled [code: 10001]";
    });
    const u4 = await install({ dir: sb.dir, mode: "update", ...FAST }, { ...deps, ui: new ScriptedUi(["Update with Files", true]) });
    expect(u4.status).toBe("deployed");
    expect(u4.files).toBeUndefined();
    expect(readManifest(sb.dir)?.files?.creation_started).toBeUndefined();

    // 5. `enable files` works even when files_declined was previously set!
    writeManifest(sb.dir, { ...u4, files_declined: true });
    const enabled = await install(
      { dir: sb.dir, mode: "update", files: true, explicitEnableFiles: true, yes: true, acceptR2Billing: true, ...FAST },
      { ...deps, ui: new ScriptedUi([], false) },
    );
    expect(enabled.files?.provisioned).toBe(true);
    expect(enabled.files_declined).toBeUndefined();
    expect(sb.state().calls.filter((c) => c.key === "secret bulk")).toHaveLength(1);
  }, 20000);

  it("resumes cleanly after an interrupted R2 bucket creation using the persisted bucket name", async () => {
    const sb = makeSandbox();
    sb.update((s) => {
      s.failNext = { "r2 bucket create": "Transient network timeout" };
    });

    const err = await install(
      { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    ).catch((e) => e);

    expect(err).toBeInstanceOf(CliError);
    const partial = readManifest(sb.dir);
    expect(partial?.status).toBe("failed");
    expect(partial?.files?.enabled).toBe(true);
    expect(partial?.files?.provisioned).toBe(false);
    const savedBucket = partial!.files!.bucket_name;

    sb.update((s) => {
      s.r2 = { acc1: { [savedBucket]: { created_at: new Date().toISOString() } } };
    });

    const resumed = await install(
      { dir: sb.dir, yes: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );

    expect(resumed.status).toBe("deployed");
    expect(resumed.files?.provisioned).toBe(true);
    expect(resumed.files?.bucket_name).toBe(savedBucket);
    expect(sb.state().calls.filter((c) => c.key === "r2 bucket create")).toHaveLength(1);
  });

  it("refuses to silently adopt an unexpected pre-existing R2 bucket during initial provisioning", async () => {
    const sb = makeSandbox();
    const first = await install(
      { dir: sb.dir, ...FAST },
      { ui: new ScriptedUi(freshAnswers()), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    const collidingBucket = filesBucketName(first.installation_id);
    sb.update((s) => {
      s.r2 = { acc1: { [collidingBucket]: { created_at: new Date().toISOString() } } };
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        install(
          { dir: sb.dir, yes: true, files: true, explicitEnableFiles: true, acceptR2Billing: true, mode: "update", ...FAST },
          { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
        ),
      ).rejects.toThrow(/already exists in this Cloudflare account/);
      expect(readManifest(sb.dir)?.files).toBeUndefined();
    }
  });

  it("preserves Files bucket on update (even with --no-files) and fails closed if provisioned bucket is missing", async () => {
    const sb = makeSandbox();
    const installed = await install(
      { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    const bucket = installed.files!.bucket_name;

    // Normal update keeps Files config without recreating the bucket
    const updated = await install(
      { dir: sb.dir, yes: true, mode: "update", ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    expect(updated.files?.bucket_name).toBe(bucket);
    expect(sb.state().calls.filter((c) => c.key === "r2 bucket create")).toHaveLength(1);

    // Passing --no-files on an installation with Files warns and NEVER deletes or detaches the bucket
    const noFilesUi = new ScriptedUi([], false);
    const preserved = await install(
      { dir: sb.dir, yes: true, files: false, mode: "update", ...FAST },
      { ui: noFilesUi, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    expect(preserved.files?.bucket_name).toBe(bucket);
    expect(sb.state().workers.acc1![preserved.worker_name]!.r2_buckets).toEqual([{ binding: "FILES", bucket_name: bucket }]);
    expect(noFilesUi.log.some((l) => /preserved and never deleted/i.test(l))).toBe(true);

    // If the bucket disappears remotely, update must fail closed (never silently recreate)
    sb.update((s) => {
      delete s.r2!.acc1![bucket];
    });
    await expect(
      install(
        { dir: sb.dir, yes: true, mode: "update", ...FAST },
        { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
      ),
    ).rejects.toThrow(/was not found in your Cloudflare account/);
    expect(sb.state().r2?.acc1?.[bucket]).toBeUndefined();
    expect(sb.state().calls.filter((c) => c.key === "r2 bucket create")).toHaveLength(1);
  });

  it("preserves in-app activation on a previously declined installation and refuses a conflicting binding", async () => {
    const sb = makeSandbox();
    const deps = { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const opts = { dir: sb.dir, yes: true, files: false, password: STRONG_PASSWORD, ...FAST };
    const m = await install(opts, deps);
    const bucket = filesBucketName(m.installation_id);
    sb.update((s) => {
      const w = s.workers.acc1![m.worker_name]!;
      expect(w.vars).toMatchObject({ TALORYS_ACCOUNT_ID: "acc1", TALORYS_WORKER_NAME: m.worker_name });
      w.r2_buckets = [{ binding: "FILES", bucket_name: bucket }];
      s.r2 = { acc1: { [bucket]: { created_at: new Date().toISOString() } } };
    });
    const updated = await install({ ...opts, mode: "update" }, deps);
    expect(updated.files_declined).toBeUndefined();
    expect(readManifest(sb.dir)?.files).toMatchObject({ enabled: true, provisioned: true, bucket_name: bucket });
    expect(sb.state().workers.acc1![m.worker_name]!.r2_buckets?.[0]?.bucket_name).toBe(bucket);
    expect(sb.state().calls.some((c) => c.key === "r2 bucket create")).toBe(false);
    sb.update((s) => { s.workers.acc1![m.worker_name]!.r2_buckets![0]!.bucket_name = "other"; });
    await expect(install({ ...opts, mode: "update" }, deps)).rejects.toThrow(/does not match/);
  });

  it("rejects malformed or contradictory Files settings before updating a deployment", () => {
    const sb = makeSandbox();
    mkdirSync(sb.dir, { recursive: true });
    const core = { installation_id: "test", account_id: "acc1", worker_name: "agent", pages_project_name: "web" };
    const valid = { enabled: true, provisioned: true, bucket_name: "talorys-test-files" };
    for (const patch of [
      { files_declined: "false" },
      { files: null },
      { files: { ...valid, enabled: "false" } },
      { files: { ...valid, bucket_name: "" } },
      { files: { ...valid, provisioned: false } },
      { files: { ...valid, creation_started: true } },
      { files: { ...valid, acknowledged_at: "invalid" } },
      { files: valid, files_declined: true },
    ]) {
      writeFileSync(join(sb.dir, "talorys.json"), JSON.stringify({ ...core, ...patch }));
      expect(() => readManifest(sb.dir)).toThrow(/invalid Files settings/);
    }
  });

  it("upgrades older manifests lacking optional fields cleanly without requiring R2", async () => {
    const sb = makeSandbox();
    const deps = { wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const first = await install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(freshAnswers()) });
    writeFileSync(
      join(sb.dir, "talorys.json"),
      JSON.stringify({
        manifest_version: 1,
        installation_id: first.installation_id,
        account_id: first.account_id,
        worker_name: first.worker_name,
        pages_project_name: first.pages_project_name,
        status: "deployed",
        created_at: first.created_at,
        updated_at: first.updated_at,
      }),
    );
    const parsed = readManifest(sb.dir);
    expect(parsed?.agent_name).toBe("Talorys");
    expect(parsed?.timezone).toBe("UTC");
    expect(parsed?.steps).toEqual([]);

    // Non-interactive upgrade succeeds without R2 acknowledgment
    const plain = await install(
      { dir: sb.dir, yes: true, mode: "update", ...FAST },
      { ...deps, ui: new ScriptedUi([], false) },
    );
    expect(plain.status).toBe("deployed");
    expect(plain.files).toBeUndefined();

    // Opting in later via --files --accept-r2-billing enables R2 cleanly
    const updated = await install(
      { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, mode: "update", ...FAST },
      { ...deps, ui: new ScriptedUi([], false) },
    );
    expect(updated.status).toBe("deployed");
    expect(updated.installation_id).toBe(first.installation_id);
    expect(updated.files?.provisioned).toBe(true);
  });

  it("validates --files / --no-files CLI flag conflicts cleanly and doctor stays healthy without Files", async ({ onTestFinished }) => {
    const sb = makeSandbox();
    const ui1 = new ScriptedUi([], false);
    expect(await main(["--dir", sb.dir, "--files", "--no-files"], { ui: ui1, wrangler: sb.wrangler() })).toBe(1);
    expect(ui1.log.some((l) => /either --files or --no-files/i.test(l))).toBe(true);

    const ui2 = new ScriptedUi([], false);
    expect(await main(["--dir", sb.dir, "--no-files", "--accept-r2-billing"], { ui: ui2, wrangler: sb.wrangler() })).toBe(1);
    expect(ui2.log.some((l) => /Cannot combine --no-files with --accept-r2-billing/i.test(l))).toBe(true);

    const ui3 = new ScriptedUi([], false);
    expect(await main(["enable", "files", "--dir", sb.dir, "--no-files"], { ui: ui3, wrangler: sb.wrangler() })).toBe(1);
    expect(ui3.log.some((l) => /Cannot pass --no-files to `enable files`/i.test(l))).toBe(true);

    // Install without Files, then run `doctor` -> exit 0 (healthy, Files reported as optional)
    await install(
      { dir: sb.dir, yes: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    // Doctor looks up templates independently of install's injected test dependencies.
    vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const docUi = new ScriptedUi([], false);
    const docCode = await main(["doctor", "--dir", sb.dir], {
      ui: docUi,
      wrangler: sb.wrangler(),
      fetch: fakeSite() as unknown as typeof fetch,
    });
    expect(docCode).toBe(0);
    expect(docUi.log).toContain("success:Backend workers.dev URL disabled");
    expect(docUi.log).toContain("success:Backend Preview URLs disabled");
    expect(docUi.log.some((l) => /Files \(R2\) is optional and not enabled/i.test(l))).toBe(true);
  });

  it.each([
    ["https://demo.pages.dev", "__Host-talorys_session"],
    ["http://localhost:5173", "talorys_session"],
  ])("authenticates, streams, resumes and restores a verified backup at %s", async (origin, cookieName) => {
    const sb = makeSandbox();
    const outDir = join(sb.root, "backup-out");
    mkdirSync(outDir, { recursive: true });

    const ver1 = "11111111-1111-4111-8111-111111111111";
    const ver2 = "22222222-2222-4222-8222-222222222222";
    const bytes1 = Buffer.from("Streaming backup payload one!");
    const bytes2 = Buffer.from("Streaming backup payload two — second file!");
    const sha1 = createHash("sha256").update(bytes1).digest("hex");
    const sha2 = createHash("sha256").update(bytes2).digest("hex");
    const pinId = "33333333-3333-4333-8333-333333333333";

    let pinReleased = false;
    let exportHits = 0;
    const restoredUploads = new Map<string, Buffer>();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/auth/login") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "set-cookie": `${cookieName}=test-sess; Path=/; HttpOnly` },
        });
      }
      expect(new Headers(init?.headers).get("cookie")).toBe(`${cookieName}=test-sess`);
      if (url.endsWith("/api/files/backup/export") && method === "POST") {
        return Response.json({
          format: "talorys-files-manifest",
          version: 1,
          snapshot_id: "snap-1",
          app_version: "legacy",
          pin_id: pinId,
          versions: [
            { id: ver1, size_bytes: bytes1.byteLength, sha256: sha1, state: "ready" },
            { id: ver2, size_bytes: bytes2.byteLength, sha256: sha2, state: "ready" },
          ],
        });
      }
      if (url.includes(`/api/files/backup/objects/${ver1}`) && method === "GET") {
        exportHits++;
        return new Response(bytes1, { status: 200, headers: { "x-content-sha256": sha1 } });
      }
      if (url.includes(`/api/files/backup/objects/${ver2}`) && method === "GET") {
        exportHits++;
        return new Response(bytes2, { status: 200, headers: { "x-content-sha256": sha2 } });
      }
      if (url.endsWith(`/api/files/backup/pins/${pinId}`) && method === "DELETE") {
        pinReleased = true;
        return Response.json({ released: 2 });
      }
      if (url.endsWith("/api/files/backup/import/manifest") && method === "POST") {
        return Response.json({
          imported: {
            files_imported: 2,
            versions_reused: 0,
            awaiting_version_ids: [ver1, ver2],
            conflicts: [],
          },
        });
      }
      if (url.includes("/api/files/backup/import/objects/") && method === "PUT") {
        const vid = url.split("/").pop()!;
        const body = init?.body as ReadableStream<Uint8Array>;
        const chunks: Uint8Array[] = [];
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) chunks.push(value);
        }
        restoredUploads.set(vid, Buffer.concat(chunks));
        return Response.json({ object: { version_id: vid, reused: false } });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    // 1. Export streams both files and releases pin.
    const firstBackup = await backupFilesCli(
      { dir: sb.dir, targetDir: outDir, url: origin, password: STRONG_PASSWORD, fetch: mockFetch },
      new ScriptedUi([], false),
    );
    expect(firstBackup).toMatchObject({
      status: "complete",
      formatVersion: 1,
      exported: 2,
      resumed: 0,
      missing: 0,
      failed: [],
    });
    expect(pinReleased).toBe(true);
    expect(existsSync(join(outDir, "talorys-files-manifest.json"))).toBe(true);
    expect(readFileSync(join(outDir, `${ver1}.bin`)).equals(bytes1)).toBe(true);
    expect(readFileSync(join(outDir, `${ver2}.bin`)).equals(bytes2)).toBe(true);

    // 2. Re-running backup resumes without re-downloading verified files!
    const hitsBeforeResume = exportHits;
    const resumedBackup = await backupFilesCli(
      { dir: sb.dir, targetDir: outDir, url: origin, password: STRONG_PASSWORD, fetch: mockFetch },
      new ScriptedUi([], false),
    );
    expect(resumedBackup).toMatchObject({
      status: "complete",
      formatVersion: 1,
      exported: 0,
      resumed: 2,
      missing: 0,
      failed: [],
    });
    expect(exportHits).toBe(hitsBeforeResume);
    const manifestPath = join(outDir, "talorys-files-manifest.json");
    const previous = readFileSync(manifestPath, "utf8");
    expect(JSON.parse(previous).app_version).toBe("legacy");
    pinReleased = false;
    await expect(backupFilesCli({
      dir: sb.dir, targetDir: outDir, url: origin, password: STRONG_PASSWORD,
      fetch: async (input, init) => {
        const response = await mockFetch(input, init);
        if (!String(input).endsWith("/api/files/backup/export")) return response;
        const payload = await response.json() as { versions: [{ id: string }] };
        payload.versions[0].id = "invalid";
        return Response.json(payload);
      },
    }, new ScriptedUi([], false))).rejects.toThrow();
    expect(pinReleased).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);

    // 3. Streaming restore uploads both files byte-for-byte.
    const restored = await restoreFilesCli(
      { dir: sb.dir, targetDir: outDir, url: origin, password: STRONG_PASSWORD, fetch: mockFetch },
      new ScriptedUi([], false),
    );
    expect(restored).toMatchObject({
      status: "complete",
      formatVersion: 1,
      filesImported: 2,
      restored: 2,
      reused: 0,
      missing: 0,
      failed: [],
      conflicts: 0,
    });
    expect(restoredUploads.get(ver1)?.equals(bytes1)).toBe(true);
    expect(restoredUploads.get(ver2)?.equals(bytes2)).toBe(true);
  });
});
