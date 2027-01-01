import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";
import { install, resetPassword } from "../src/install";
import { manifestPath, readManifest, writeManifest } from "../src/manifest";
import { Wrangler } from "../src/wrangler";
import { fakeSite, makeSandbox, ScriptedUi, STRONG_PASSWORD } from "./helpers";

function setup() {
  const sb = makeSandbox();
  const wrangler = sb.wrangler();
  const run = () => install({ dir: sb.dir, yes: true, password: STRONG_PASSWORD },
    { ui: new ScriptedUi([], false), wrangler, fetch: fakeSite(), templates: sb.templates });
  return { ...sb, run, wrangler };
}

describe("private Worker lifecycle", () => {
  it("creates privately, checks before and after upload, and checks again before Pages", async () => {
    const sb = setup();
    const m = await sb.run();
    expect(m.worker_id).toBeTruthy();
    expect(sb.state().calls.map(c => c.key).filter(k =>
      ["worker create", "worker read", "deploy", "secret bulk", "pages deploy"].includes(k)
    )).toEqual(["worker create", "worker read", "deploy", "worker read", "secret bulk", "worker read", "pages deploy"]);
  });

  it("resumes an empty Worker after a failed upload without querying active bindings", async () => {
    const sb = setup();
    sb.update(s => { s.failNext.deploy = "fetch failed"; });
    await expect(sb.run()).rejects.toThrow();
    const id = readManifest(sb.dir)!.worker_id;
    expect(id).toBeTruthy();
    expect((await sb.run()).worker_id).toBe(id);
    const keys = sb.state().calls.map(c => c.key);
    expect(keys.filter(k => k === "worker create")).toHaveLength(1);
    expect(keys).not.toContain("versions");
    expect(keys).not.toContain("secret list");
  });

  it("recovers when creation succeeds but its response is lost", async () => {
    const sb = setup();
    const create = sb.wrangler.createPrivateWorker.bind(sb.wrangler);
    vi.spyOn(sb.wrangler, "createPrivateWorker").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error("lost response");
    });
    await expect(sb.run()).rejects.toThrow("lost response");
    expect(readManifest(sb.dir)?.worker_creation_tag).toBeTruthy();
    expect((await sb.run()).worker_creation_tag).toBeUndefined();
    expect(sb.state().calls.filter(c => c.key === "worker create")).toHaveLength(1);
  });

  it("pins legacy identities and refuses a mismatched Worker before updating", async () => {
    const sb = setup();
    const first = await sb.run();
    const legacy = { ...first };
    delete legacy.worker_id;
    writeManifest(sb.dir, legacy);
    expect((await sb.run()).worker_id).toEqual(first.worker_id);
    writeManifest(sb.dir, { ...first, worker_id: "different" });
    await expect(sb.run()).rejects.toThrow(/identity differs/);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(2);
  });

  it("reports a public preview flag in doctor without changing settings and completes remaining checks", async ({ onTestFinished }) => {
    const sb = setup();
    const m = await sb.run();
    sb.update(s => { Object.assign(s.workers.acc1![m.worker_name]!, { preview_urls: true }); });
    vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const ui = new ScriptedUi([], false);
    expect(await main(["doctor", "--dir", sb.dir], { ui, wrangler: sb.wrangler, fetch: fakeSite() as unknown as typeof fetch })).toBe(1);
    expect(ui.log.some(line => line.includes("Cannot confirm disabled Preview URLs"))).toBe(true);
    expect(ui.log.some(line => line.includes(`Pages project ${m.pages_project_name} exists`))).toBe(true);
    expect(ui.log.some(line => line.startsWith("outro:") && line.includes("problem(s) found"))).toBe(true);
    expect(ui.log.some(line => line.includes("Setup did not finish"))).toBe(false);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(1);
  });

  it("reports an empty private Worker in doctor cleanly with an outro and without querying bindings", async ({ onTestFinished }) => {
    const sb = setup();
    sb.update(s => { s.failNext.deploy = "fetch failed"; });
    await expect(sb.run()).rejects.toThrow();
    vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const ui = new ScriptedUi([], false);
    expect(await main(["doctor", "--dir", sb.dir], { ui, wrangler: sb.wrangler, fetch: fakeSite() as unknown as typeof fetch })).toBe(1);
    expect(ui.log).toContain("success:Backend workers.dev URL disabled");
    expect(ui.log).toContain("success:Backend Preview URLs disabled");
    expect(ui.log.some(line => line.includes("Private Worker has no deployment yet"))).toBe(true);
    expect(ui.log.some(line => line.startsWith("outro:") && line.includes("problem(s) found"))).toBe(true);
    expect(sb.state().calls.map(c => c.key)).not.toContain("versions");
  });

  it("rejects invalid or conflicting Worker identity fields in talorys.json", async () => {
    const sb = setup();
    const m = await sb.run();
    const path = manifestPath(sb.dir);
    for (const bad of [
      { ...m, worker_id: undefined, worker_creation_tag: "" },
      { ...m, worker_id: undefined, worker_creation_tag: "   " },
      { ...m, worker_id: undefined, worker_creation_tag: 123 },
      { ...m, worker_creation_tag: "talorys-tag" },
    ]) {
      writeFileSync(path, JSON.stringify(bad));
      expect(() => readManifest(sb.dir)).toThrow(/Invalid Worker identity/);
    }
    await expect(sb.wrangler.createPrivateWorker(m.worker_name, "")).rejects.toThrow(/Invalid Worker creation tag/);
  });

  it("blocks reset-password on mismatched identity, public URLs, or an undeployed Worker", async () => {
    const sb = setup();
    const m = await sb.run();

    writeManifest(sb.dir, { ...m, worker_id: "different" });
    await expect(
      resetPassword({ dir: sb.dir, password: "Another-Strong-Password-9" }, { ui: new ScriptedUi([], false), wrangler: sb.wrangler }),
    ).rejects.toThrow(/identity differs/);

    writeManifest(sb.dir, m);
    sb.update(s => { Object.assign(s.workers.acc1![m.worker_name]!, { preview_urls: true }); });
    await expect(
      resetPassword({ dir: sb.dir, password: "Another-Strong-Password-9" }, { ui: new ScriptedUi([], false), wrangler: sb.wrangler }),
    ).rejects.toThrow(/Cannot confirm disabled Preview URLs/);

    sb.update(s => { Object.assign(s.workers.acc1![m.worker_name]!, { preview_urls: false, deploys: 0 }); });
    await expect(
      resetPassword({ dir: sb.dir, password: "Another-Strong-Password-9" }, { ui: new ScriptedUi([], false), wrangler: sb.wrangler }),
    ).rejects.toThrow(/has no deployment yet/);

    expect(sb.state().calls.filter(c => c.key === "secret bulk")).toHaveLength(1);
  });

  it("parses auth token JSON even with leading warnings and checks all 10007 errors", async ({ onTestFinished }) => {
    const sb = setup();
    const m = await sb.run();
    const wrangler = new Wrangler(async () => ({
      code: 0,
      stdout: `[WARNING] Notice before JSON\n${JSON.stringify({ type: "api_token", token: "test-token" })}\n`,
      stderr: "",
    }));
    wrangler.accountId = "acc1";
    expect(await wrangler.privateWorker(m.worker_name, m.worker_id)).toBe(m.worker_id);

    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ success: false, errors: [{ code: 99999 }, { code: 10007 }] }, { status: 404 }),
    );
    onTestFinished(() => { spy.mockRestore(); });
    expect(await wrangler.privateWorker("talorys-missing0-agent")).toBeNull();
  });

  it("blocks upload when the read fails and keeps API errors out of diagnostics", async ({ onTestFinished }) => {
    const sb = setup();
    const original = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
      if (init?.method === "GET") throw new Error("private upstream details");
      return original(url, init);
    });
    onTestFinished(() => { spy.mockRestore(); });
    await expect(sb.run()).rejects.toThrow(/^Cannot confirm Worker privacy\.$/);
    expect(sb.state().calls.map(c => c.key)).not.toContain("deploy");
  });

  it.each([
    [1, "workers_dev", true, "deploy"],
    [1, "preview_urls", undefined, "deploy"],
    [2, "preview_urls", true, "secret bulk"],
    [3, "workers_dev", true, "pages deploy"],
  ] as const)("stops on privacy read %i if %s is %s", async (step, key, value, forbidden) => {
    const sb = setup();
    let reads = 0;
    const read = sb.wrangler.privateWorker.bind(sb.wrangler);
    vi.spyOn(sb.wrangler, "privateWorker").mockImplementation(async (...args) => {
      if (++reads === step) sb.update(s => { Object.assign(s.workers.acc1![args[0]]!, { [key]: value }); });
      return read(...args);
    });
    await expect(sb.run()).rejects.toThrow(/Cannot confirm disabled/);
    expect(sb.state().calls.map(c => c.key)).not.toContain(forbidden);
  });
});
