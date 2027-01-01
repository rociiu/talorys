// Shared by Vitest and the packaged CLI subprocess. Only intercept Worker metadata.
import { readFileSync, writeFileSync } from "node:fs";
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const match = /^https:\/\/api.cloudflare.com\/client\/v4\/accounts\/([^/]+)\/workers\/workers(?:\/([^/]+))?$/.exec(String(url));
  if (!match) return original(url, init);
  if (init.headers.authorization !== "Bearer test-token" || init.redirect !== "error") throw new Error("Unexpected API request");
  const path = process.env.FAKE_CF_STATE;
  const state = JSON.parse(readFileSync(path, "utf8"));
  const account = match[1];
  const workers = state.workers[account] ??= {};
  const body = init.body && JSON.parse(init.body);
  const name = match[2] ?? body.name;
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
