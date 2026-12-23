import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { install } from "../src/install";
import { backupFilesCli, restoreFilesCli } from "../src/backup-files";
import { readManifest, writeManifest } from "../src/manifest";
import { filesBucketName } from "../src/config";
import { CliError } from "../src/errors";
import { fakeSite, makeSandbox, ScriptedUi, STRONG_PASSWORD } from "./helpers";

const FAST = { verifyTimeoutMs: 2000 };

function freshAnswers() {
  return ["", STRONG_PASSWORD, STRONG_PASSWORD, true, true];
}

describe("installer: required Files (R2) provisioning", () => {
  it("includes Files on interactive installs and stops before writing on declined billing", async () => {
    const sb = makeSandbox();
    const deps = { wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    await expect(install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(["", STRONG_PASSWORD, STRONG_PASSWORD, false]) })).rejects.toThrow(/cancelled/);
    expect(readManifest(sb.dir)).toBeNull();
    const installed = await install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(freshAnswers()) });
    expect(installed.files?.provisioned).toBe(true);
    expect(sb.state().workers.acc1![installed.worker_name]!.r2_buckets).toEqual([
      { binding: "FILES", bucket_name: filesBucketName(installed.installation_id) },
    ]);
  });

  it("refuses unattended setup without --accept-r2-billing", async () => {
    const sb = makeSandbox();
    const err = await install(
      { dir: sb.dir, yes: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/acknowledging the Cloudflare R2 subscription/);
    expect((err as CliError).hint).toContain("--accept-r2-billing");
    expect(sb.state().calls.some((c) => c.key === "r2 bucket create")).toBe(false);
  });

  it("provisions dedicated private R2 bucket on Worker only with --accept-r2-billing", async () => {
    const sb = makeSandbox();
    const ui = new ScriptedUi([], false);
    const manifest = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );

    const expectedBucket = filesBucketName(manifest.installation_id);
    expect(manifest.files?.enabled).toBe(true);
    expect(manifest.files?.provisioned).toBe(true);
    expect(manifest.files?.bucket_name).toBe(expectedBucket);
    expect(manifest.files?.acknowledged_at).toBeTruthy();
    expect(manifest.steps).toContain("r2-bucket");

    // Disclosure text shown (R2 subscription & no guaranteed zero bill)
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

  it.each(["r2 bucket info", "r2 bucket create"])("stops legacy upgrades on %s failure and retries with Files", async (step) => {
    const sb = makeSandbox();
    const deps = { wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const first = await install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(freshAnswers()) });
    writeManifest(sb.dir, { ...first, files: undefined, files_declined: true });
    sb.update((s) => {
      s.r2 = {};
      s.failNext[step] = "Permission denied [code: 10001]";
    });
    const update = { dir: sb.dir, mode: "update" as const, ...FAST };
    const before = readManifest(sb.dir);
    await expect(install(update, { ...deps, ui: new ScriptedUi([false]) })).rejects.toThrow(/cancelled/);
    expect(readManifest(sb.dir)).toEqual(before);
    await expect(install(update, { ...deps, ui: new ScriptedUi([true, true]) })).rejects.toThrow();
    expect(sb.state().workers.acc1![first.worker_name]!.deploys).toBe(1);
    expect(readManifest(sb.dir)?.files?.creation_started).toBeUndefined();
    const retry = await install({ ...update, yes: true, acceptR2Billing: true }, { ...deps, ui: new ScriptedUi([], false) });
    expect(retry.files?.provisioned).toBe(true);
    expect(retry.files_declined).toBeUndefined();
    expect(sb.state().calls.filter((c) => c.key === "secret bulk")).toHaveLength(1);
  }, 15000);

  it("resumes cleanly after an interrupted R2 bucket creation using the persisted bucket name", async () => {
    const sb = makeSandbox();
    sb.update((s) => {
      s.failNext = { "r2 bucket create": "Transient network timeout" };
    });

    const err = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    ).catch((e) => e);

    expect(err).toBeInstanceOf(CliError);
    const partial = readManifest(sb.dir);
    expect(partial?.status).toBe("failed");
    expect(partial?.files?.enabled).toBe(true);
    expect(partial?.files?.provisioned).toBe(false);
    const savedBucket = partial!.files!.bucket_name;

    // Simulate bucket already created remotely before interruption, then resume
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
    // Should NOT attempt a duplicate create when resuming a recorded bucket that already exists
    expect(sb.state().calls.filter((c) => c.key === "r2 bucket create")).toHaveLength(1);
  });

  it("refuses to silently adopt an unexpected pre-existing R2 bucket during initial provisioning", async () => {
    const sb = makeSandbox();
    const first = await install(
      { dir: sb.dir, ...FAST },
      { ui: new ScriptedUi(freshAnswers()), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    writeManifest(sb.dir, { ...first, files: undefined });
    const collidingBucket = filesBucketName(first.installation_id);
    sb.update((s) => {
      s.r2 = { acc1: { [collidingBucket]: { created_at: new Date().toISOString() } } };
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        install(
          { dir: sb.dir, yes: true, acceptR2Billing: true, mode: "update", ...FAST },
          { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
        ),
      ).rejects.toThrow(/already exists in this Cloudflare account/);
      expect(readManifest(sb.dir)?.files).toBeUndefined();
    }
  });

  it("preserves Files config on update and fails closed if the provisioned R2 bucket is missing", async () => {
    const sb = makeSandbox();
    const installed = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    const bucket = installed.files!.bucket_name;

    // Normal update keeps Files config without recreating the bucket
    const updated = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, mode: "update", ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    expect(updated.files?.bucket_name).toBe(bucket);
    expect(sb.state().calls.filter((c) => c.key === "r2 bucket create")).toHaveLength(1);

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

  it("fails closed if an existing manifest has files.enabled but missing bucket when updating", async () => {
    const sb = makeSandbox();
    const installed = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    writeManifest(sb.dir, {
      ...installed,
      files: { ...installed.files!, bucket_name: "talorys-missing-files" },
    });
    await expect(
      install(
        { dir: sb.dir, yes: true, mode: "update", ...FAST },
        { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
      ),
    ).rejects.toThrow(/was not found/);
  });

  it("upgrades older manifests lacking optional fields cleanly", async () => {
    const sb = makeSandbox();
    const deps = { wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates };
    const first = await install({ dir: sb.dir, ...FAST }, { ...deps, ui: new ScriptedUi(freshAnswers()) });
    // Simulate a legacy v1 manifest created before semantic/files/steps/timezone existed.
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
    sb.update((s) => { s.r2 = {}; });
    const parsed = readManifest(sb.dir);
    expect(parsed?.agent_name).toBe("Talorys");
    expect(parsed?.timezone).toBe("UTC");
    expect(parsed?.steps).toEqual([]);
    await expect(install({ dir: sb.dir, yes: true, mode: "update" }, { ...deps, ui: new ScriptedUi([], false) })).rejects.toThrow(/acknowledging/);

    const updated = await install(
      { dir: sb.dir, yes: true, acceptR2Billing: true, mode: "update", ...FAST },
      { ...deps, ui: new ScriptedUi([], false) },
    );
    expect(updated.status).toBe("deployed");
    expect(updated.installation_id).toBe(first.installation_id);
    expect(updated.files?.provisioned).toBe(true);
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
