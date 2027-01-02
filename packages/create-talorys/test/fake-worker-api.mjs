// Shared by Vitest and the packaged CLI subprocess. Intercept Worker and Pages metadata.
import { readFileSync, writeFileSync } from "node:fs";
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  // status and doctor use the recorded Pages URL. Keep those requests local too.
  if (process.env.TALORYS_TEST_VERIFY_ORIGIN && /^https:\/\/talorys-[a-z0-9]+-web\.pages\.dev\//.test(String(url))) {
    return original(new URL(new URL(url).pathname, process.env.TALORYS_TEST_VERIFY_ORIGIN), init);
  }
  const repair = /^https:\/\/api.cloudflare.com\/client\/v4\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/subdomain$/.exec(String(url));
  const pages = /^https:\/\/api.cloudflare.com\/client\/v4\/accounts\/([^/]+)\/pages\/projects(?:\/([^/]+))?$/.exec(String(url));
  const match = pages ?? repair ?? /^https:\/\/api.cloudflare.com\/client\/v4\/accounts\/([^/]+)\/workers\/workers(?:\/([^/]+))?$/.exec(String(url));
  if (!match) return original(url, init);
  const valid = process.env.FAKE_AUTH_TYPE === "api_key"
    ? init.headers["x-auth-key"] === "test-key" && init.headers["x-auth-email"] === "test@example.org"
    : init.headers.authorization === "Bearer test-token";
  if (!valid || init.redirect !== "error" || !init.dispatcher) throw new Error("Unexpected API request");
  const path = process.env.FAKE_CF_STATE;
  const state = JSON.parse(readFileSync(path, "utf8"));
  const account = match[1];
  const workers = state.workers[account] ??= {};
  const body = init.body && JSON.parse(init.body);
  const name = match[2] ?? body.name;
  if (pages) {
    const projects = state.pages[account] ??= {};
    const create = init.method === "POST";
    const key = create ? "pages project create" : "pages read";
    state.calls.push({ key, args: [name], account });
    if (state.failNext[key]) {
      delete state.failNext[key];
      writeFileSync(path, JSON.stringify(state));
      return Response.json({ success: false }, { status: 403 });
    }
    if (create) {
      if (projects[name]) throw new Error("Duplicate project");
      projects[name] = { id: "project-" + name, subdomain: name + (state.subdomainSuffix ?? "") + ".pages.dev",
        tag: body.deployment_configs.production.env_vars.TALORYS_CREATION_TAG.value, deployments: 0 };
    }
    writeFileSync(path, JSON.stringify(state));
    const p = projects[name];
    if (!p) return Response.json({ success: false, errors: [{ code: 8000007 }] }, { status: 404 });
    return Response.json({ success: true, result: { name, id: p.id, subdomain: p.subdomain,
      deployment_configs: { production: { services: p.deployments ? { AGENT: { service: p.service ?? name.replace(/-web$/, "-agent") } } : {}, env_vars: { TALORYS_CREATION_TAG: { value: p.tag } } } } } });
  }
  if (repair) {
    if (body.enabled !== false || body.previews_enabled !== false || Object.keys(body).length !== 2) throw new Error("Invalid repair");
    state.calls.push({ key: "disable URLs", args: [name], account });
    if (!state.ignoreRepair) Object.assign(workers[name], { workers_dev: false, preview_urls: false });
    writeFileSync(path, JSON.stringify(state));
    return Response.json({ success: true, result: body });
  }
  const create = init.method === "POST";
  state.calls.push({ key: create ? "worker create" : "worker read", args: [name], account });
  if (create) {
    if (workers[name] || body.subdomain.enabled !== false || body.subdomain.previews_enabled !== false) throw new Error("Invalid create");
    workers[name] = { id: "id-" + name, tags: body.tags, workers_dev: false, preview_urls: false, migrations: [], deploys: 0, secrets: {} };
  }
  writeFileSync(path, JSON.stringify(state));
  const w = workers[name];
  if (!w) return Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
  return Response.json({ success: true, result: {
    id: w.id, name, tags: w.tags, subdomain: { enabled: w.workers_dev, previews_enabled: w.preview_urls },
  } });
};
