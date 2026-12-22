import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { install } from "../src/install";
import { readManifest, writeManifest } from "../src/manifest";
import { filesBucketName } from "../src/config";
import { CliError } from "../src/errors";
import { fakeSite, makeSandbox, ScriptedUi, STRONG_PASSWORD } from "./helpers";

const FAST = { verifyTimeoutMs: 2000 };

function freshAnswers() {
  return ["", STRONG_PASSWORD, STRONG_PASSWORD, true];
}

describe("installer: optional Files (R2) provisioning", () => {
  it("default installation creates no R2 bucket and emits no r2_buckets binding", async () => {
    const sb = makeSandbox();
    const manifest = await install(
      { dir: sb.dir, ...FAST },
      { ui: new ScriptedUi(freshAnswers()), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );

    expect(manifest.files).toBeUndefined();
    const state = sb.state();
    expect(state.calls.some((c) => c.key.startsWith("r2 "))).toBe(false);
    expect(state.workers.acc1![manifest.worker_name]!.r2_buckets).toBeUndefined();
    const agentCfg = readFileSync(join(sb.dir, "agent/wrangler.jsonc"), "utf8");
    const pagesCfg = readFileSync(join(sb.dir, "web/wrangler.jsonc"), "utf8");
    expect(agentCfg).not.toContain("r2_buckets");
    expect(pagesCfg).not.toContain("r2_buckets");
  });

  it("refuses --files non-interactively without --accept-r2-billing", async () => {
    const sb = makeSandbox();
    const err = await install(
      { dir: sb.dir, yes: true, files: true, password: STRONG_PASSWORD, ...FAST },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/acknowledging the Cloudflare R2 subscription/);
    expect((err as CliError).hint).toContain("--accept-r2-billing");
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

    // Disclosure text shown (R2 subscription & no guaranteed zero bill)
    expect(ui.log.some((l) => l.includes("R2 subscription") && l.includes("cannot guarantee a zero Cloudflare bill"))).toBe(true);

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

  it("enables Files on an existing installation without touching secrets or Durable Object data", async () => {
    const sb = makeSandbox();
    const first = await install(
      { dir: sb.dir, ...FAST },
      { ui: new ScriptedUi(freshAnswers()), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );
    const secretsBefore = sb.state().workers.acc1![first.worker_name]!.secrets;

    // Simulate `npx create-talorys enable files` (mode: "update", files: true)
    const ui = new ScriptedUi([true, true]); // confirm update, confirm R2 disclosure
    const enabled = await install(
      { dir: sb.dir, files: true, mode: "update", ...FAST },
      { ui, wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
    );

    const expectedBucket = filesBucketName(first.installation_id);
    expect(enabled.installation_id).toBe(first.installation_id);
    expect(enabled.files?.enabled).toBe(true);
    expect(enabled.files?.provisioned).toBe(true);
    expect(enabled.files?.bucket_name).toBe(expectedBucket);

    const state = sb.state();
    expect(state.workers.acc1![first.worker_name]!.secrets).toEqual(secretsBefore);
    expect(state.workers.acc1![first.worker_name]!.durableObjectData).toBe("owner-data");
    expect(state.workers.acc1![first.worker_name]!.r2_buckets).toEqual([
      { binding: "FILES", bucket_name: expectedBucket },
    ]);
  });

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

  it("refuses to silently adopt an unexpected pre-existing R2 bucket on fresh opt-in", async () => {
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
          { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, mode: "update", ...FAST },
          { ui: new ScriptedUi([], false), wrangler: sb.wrangler(), fetch: fakeSite(), templates: sb.templates },
        ),
      ).rejects.toThrow(/already exists in this Cloudflare account/);
      expect(readManifest(sb.dir)?.files).toBeUndefined();
    }
  });

  it("preserves Files config on update and fails closed if the provisioned R2 bucket is missing", async () => {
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
      { dir: sb.dir, yes: true, files: true, acceptR2Billing: true, password: STRONG_PASSWORD, ...FAST },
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
});
