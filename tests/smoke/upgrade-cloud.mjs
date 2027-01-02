import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export function packages(root, work, from) {
  if (from && !["0.1.7", "0.1.8", "0.5.0", "0.6.0"].includes(from)) throw new Error("Unsupported source release");
  function npm(args, cwd) {
    const npmCli = process.env.npm_execpath;
    assert.ok(npmCli, "Run through npm run test:smoke");
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(CLOUDFLARE_|CF_|TALORYS_)/.test(key)) delete env[key];
    return execFileSync(process.execPath, [npmCli, ...args], { cwd, env, encoding: "utf8" });
  }
  const [pkg] = JSON.parse(npm(["pack", "--json", "--pack-destination", work], join(root, "packages/create-talorys")));
  function install(label, spec) {
    const dir = join(work, label);
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{"private":true}');
    npm(["install", "--omit=dev", "--no-audit", "--no-fund", spec], dir);
    return join(dir, "node_modules/create-talorys/dist/cli.js");
  }
  const candidate = install("candidate", join(work, pkg.filename));
  return { candidate, initial: from ? install("source", "create-talorys@" + from) : candidate };
}

export async function resourceSnapshot(manifest, token) {
  const { account_id, worker_name, pages_project_name } = manifest;
  const get = async path => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account_id}/${path}`, {
      headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(30000),
    });
    assert.ok(response.ok, `Cloudflare metadata lookup failed (${response.status})`);
    const data = await response.json();
    assert.equal(data.success, true);
    return data;
  };
  const { result: worker } = await get("workers/workers/" + worker_name);
  assert.equal(worker.subdomain.enabled, false);
  assert.equal(worker.subdomain.previews_enabled, false);
  const { result: project } = await get("pages/projects/" + pages_project_name);
  const namespaces = [];
  for (let page = 1; ; page++) {
    const data = await get("workers/durable_objects/namespaces?per_page=100&page=" + page);
    namespaces.push(...data.result.filter(ns => ns.script === worker_name));
    if (page * 100 >= data.result_info.total_count) break;
    assert.ok(data.result.length && page < 100, "Cannot verify namespace inventory");
  }
  assert.equal(namespaces.length, 1);
  assert.equal(namespaces[0].use_sqlite, true);
  assert.ok(worker.id && project.id && namespaces[0].id);
  return { worker: worker.id, project: project.id, namespace: namespaces[0].id, url: manifest.public_url,
    installation: manifest.installation_id, account: account_id, bucket: manifest.files?.bucket_name };
}
