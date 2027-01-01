import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";
import { install } from "../src/install";
import { readManifest, writeManifest } from "../src/manifest";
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

  it("reports a public preview flag in doctor without changing settings", async ({ onTestFinished }) => {
    const sb = setup();
    const m = await sb.run();
    sb.update(s => { Object.assign(s.workers.acc1![m.worker_name]!, { preview_urls: true }); });
    vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const ui = new ScriptedUi([], false);
    expect(await main(["doctor", "--dir", sb.dir], { ui, wrangler: sb.wrangler })).toBe(1);
    expect(ui.log.some(line => line.includes("Cannot confirm disabled Preview URLs"))).toBe(true);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(1);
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
