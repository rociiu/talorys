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

describe("safe retries and upgrades", () => {
  it("requires explicit consent and verifies URL remediation before deployment", async () => {
    const sb = setup();
    const first = await sb.run();
    const update = () => install({ dir: sb.dir, yes: true, disableWorkerUrls: true, mode: "update" },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler, fetch: fakeSite(), templates: sb.templates });
    sb.update(s => {
      s.workers.acc1![first.worker_name]!.workers_dev = true;
      Object.assign(s, { ignoreRepair: true });
    });
    await expect(sb.run()).rejects.toThrow(/workers.dev/);
    expect(sb.state().calls.map(c => c.key)).not.toContain("disable URLs");
    await expect(update()).rejects.toThrow(/workers.dev/);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(1);
    sb.update(s => { Object.assign(s, { ignoreRepair: false }); });
    expect((await update()).worker_id).toEqual(first.worker_id);
    const calls = sb.state().calls.map(c => c.key);
    expect(calls.slice(calls.lastIndexOf("disable URLs") + 1, calls.lastIndexOf("disable URLs") + 3)).toEqual(["auth", "worker read"]);
    expect(calls.filter(k => k === "worker create")).toHaveLength(1);
  });

  it("excludes concurrent installs and resets without replacing credentials", async () => {
    const sb = setup();
    const ongoing = sb.run();
    await expect(sb.run()).rejects.toThrow(/still be running/);
    await expect(resetPassword({ dir: sb.dir }, { ui: new ScriptedUi([], false), wrangler: sb.wrangler })).rejects.toThrow(/still be running/);
    const first = await ongoing;
    const deps = { ui: new ScriptedUi([], false), wrangler: sb.wrangler, templates: sb.templates, fetch: fakeSite() };
    const update = install({ dir: sb.dir, mode: "update", yes: true }, deps);
    await expect(resetPassword({ dir: sb.dir }, deps)).rejects.toThrow(/still be running/);
    await expect(install({ dir: sb.dir, mode: "update", files: true, explicitEnableFiles: true }, deps)).rejects.toThrow(/still be running/);
    expect((await update).worker_id).toBe(first.worker_id);
    expect(sb.state().calls.filter(c => c.key === "secret bulk")).toHaveLength(1);
  });

  it.each(["worker create", "deploy", "secret bulk", "pages deploy", "health"])("resumes after %s confirmation is lost", async step => {
    const sb = setup();
    const original = sb.wrangler;
    if (step === "worker create") vi.spyOn(original, "createPrivateWorker").mockRejectedValueOnce(new Error("network"));
    if (step === "health") {
      await expect(install({ dir: sb.dir, yes: true, password: STRONG_PASSWORD, verifyTimeoutMs: 1 },
        { ui: new ScriptedUi([], false), wrangler: original, fetch: fakeSite({ healthy: false }), templates: sb.templates })).rejects.toThrow();
    } else {
      if (step !== "worker create") {
        const method = step === "deploy" ? "deployWorker" : step === "secret bulk" ? "putSecrets" : "deployPages";
        const normal = original[method].bind(original);
        vi.spyOn(original, method).mockImplementationOnce(async (...args: unknown[]) => {
          await Reflect.apply(normal, original, args);
          throw new Error("network");
        });
      }
      await expect(sb.run()).rejects.toThrow(/network/);
    }
    const before = readManifest(sb.dir)!;
    const after = await sb.run();
    expect(after.installation_id).toBe(before.installation_id);
    expect(Object.keys(sb.state().workers.acc1!)).toEqual([after.worker_name]);
    expect(Object.keys(sb.state().pages.acc1!)).toEqual([after.pages_project_name]);
    expect(sb.state().calls.filter(c => c.key === "secret bulk")).toHaveLength(1);
  });

  it.each(["secret list", "versions", "deployments", "pages project list", "deploy"])("stops on ambiguous %s during update", async key => {
    const sb = setup();
    const first = await sb.run();
    const old = sb.state().workers.acc1![first.worker_name]!;
    sb.update(s => { s.failNext[key] = "not found [code: 10007]"; });
    await expect(sb.run()).rejects.toThrow();
    expect(sb.state().workers.acc1![first.worker_name]).toEqual(old);
    expect((await sb.run()).worker_id).toBe(first.worker_id);
    expect(sb.state().workers.acc1![first.worker_name]!.secrets).toEqual(old.secrets);
  });

  it("blocks account, project, partial key pair and legacy installation mismatches", async () => {
    const sb = setup();
    const first = await sb.run();
    await expect(install({ dir: sb.dir, accountId: "other", yes: true },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler, templates: sb.templates })).rejects.toThrow(/Account differs/);
    sb.update(s => { delete s.workers.acc1![first.worker_name]!.secrets.VAPID_PRIVATE_KEY; });
    await expect(sb.run()).rejects.toThrow(/Incomplete Web Push/);
    sb.update(s => { s.workers.acc1![first.worker_name]!.vars.TALORYS_INSTALLATION_ID = "other"; });
    await expect(sb.run()).rejects.toThrow(/installation ID/);
    sb.update(s => { delete s.pages.acc1![first.pages_project_name]; });
    await expect(sb.run()).rejects.toThrow(/original Pages/);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(1);
  });
});

it("never starts login from doctor or --yes, even with a terminal", async ({ onTestFinished }) => {
  const sb = setup();
  await sb.run();
  sb.update(s => { s.loggedIn = false; });
  vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const command of ["doctor", "update"]) {
    const code = await main([command, "--yes", "--dir", sb.dir], { wrangler: sb.wrangler, ui: new ScriptedUi([], true) });
    expect(code).toBe(1);
  }
  expect(sb.state().calls.map(c => c.key)).not.toContain("login");
});

it("does not replace a partial owner credential set on an established deployment", async () => {
  const sb = setup();
  const first = await sb.run();
  sb.update(s => { delete s.workers.acc1![first.worker_name]!.secrets.SESSION_SECRET; });
  await expect(sb.run()).rejects.toThrow(/existing owner credentials/);
  expect(sb.state().calls.filter(c => c.key === "secret bulk")).toHaveLength(1);
});

describe("immutable Pages identity", () => {
  it.each(["before", "lost response", "metadata unavailable"])("resumes creation after %s", async boundary => {
    const sb = setup();
    const request = sb.wrangler.pagesProject.bind(sb.wrangler);
    let created = false;
    const spy = vi.spyOn(sb.wrangler, "pagesProject").mockImplementation(async (name, create) => {
      if (create) {
        expect(readManifest(sb.dir)?.pages_creation_tag).toBe(create.tag);
        if (boundary === "before") throw new Error("interrupted");
        await request(name, create);
        created = true;
        if (boundary === "lost response") throw new Error("interrupted");
        return request(name);
      }
      if (created) throw new Error("interrupted");
      return request(name);
    });
    await expect(sb.run()).rejects.toThrow("interrupted");
    spy.mockRestore();
    const before = readManifest(sb.dir)!;
    if (boundary === "metadata unavailable") expect(before.pages_project_id).toBeTruthy();
    else expect(before.pages_creation_tag).toBeTruthy();
    const after = await sb.run();
    expect(after.pages_creation_tag).toBeUndefined();
    expect(after.pages_project_id).toBe(sb.state().pages.acc1![after.pages_project_name]!.id);
    expect(sb.state().calls.filter(c => c.key === "pages project create")).toHaveLength(1);
    expect(sb.state().calls.filter(c => c.key === "secret bulk")).toHaveLength(1);
  });

  it("pins historical projects, rejects replacements in doctor and update, and never rewrites their URL", async ({ onTestFinished }) => {
    const sb = setup();
    const original = await sb.run();
    const legacy = { ...original };
    delete legacy.pages_project_id;
    legacy.public_url = null;
    writeManifest(sb.dir, legacy);
    sb.update(s => { s.pages.acc1![original.pages_project_name]!.service = "another-worker"; });
    await expect(sb.run()).rejects.toThrow(/original Pages/);
    expect(readManifest(sb.dir)?.pages_project_id).toBeUndefined();
    sb.update(s => { delete s.pages.acc1![original.pages_project_name]!.service; });
    expect((await sb.run()).pages_project_id).toBe(original.pages_project_id);
    sb.update(s => { s.pages.acc1![original.pages_project_name]!.id = "replacement"; });
    await expect(sb.run()).rejects.toThrow(/original Pages/);
    vi.stubEnv("TALORYS_TEMPLATES_DIR", sb.templates);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const ui = new ScriptedUi([], false);
    expect(await main(["doctor", "--dir", sb.dir], { ui, wrangler: sb.wrangler, fetch: fakeSite() as unknown as typeof fetch })).toBe(1);
    expect(ui.log.join(" ")).toContain("original Pages");
    expect(readManifest(sb.dir)?.pages_project_id).toBe(original.pages_project_id);
    expect(sb.state().pages.acc1![original.pages_project_name]!.deployments).toBe(2);
  });

  it("rejects missing permission and malformed project metadata before updating", async () => {
    const sb = setup();
    const first = await sb.run();
    sb.update(s => { s.failNext["pages read"] = "403"; });
    await expect(sb.run()).rejects.toThrow(/403/);
    sb.update(s => { s.pages.acc1![first.pages_project_name]!.id = ""; });
    await expect(sb.run()).rejects.toThrow(/Pages project identity/);
    expect(sb.state().calls.filter(c => c.key === "deploy")).toHaveLength(1);
  });

  it("requires exact explicit confirmation when a pending marker is absent and refuses conflicting markers", async () => {
    const sb = setup();
    const first = await sb.run();
    const pending = { ...first, public_url: null, pages_creation_tag: crypto.randomUUID() };
    delete pending.pages_project_id;
    writeManifest(sb.dir, pending);
    const confirm = (id: string) => install({ dir: sb.dir, yes: true, confirmPagesId: id },
      { ui: new ScriptedUi([], false), wrangler: sb.wrangler, fetch: fakeSite(), templates: sb.templates });
    await expect(confirm(first.pages_project_id!)).rejects.toThrow(/ownership/);
    sb.update(s => { delete s.pages.acc1![first.pages_project_name]!.tag; });
    await expect(sb.run()).rejects.toThrow(/ownership/);
    await expect(confirm("wrong")).rejects.toThrow(/ownership/);
    expect((await confirm(first.pages_project_id!)).public_url).toBe(first.public_url);
  });
});
