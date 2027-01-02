import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { COMPATIBILITY_DATE } from "./config";
import { CliError } from "./errors";
import { writeManifest, type Manifest } from "./manifest";
import type { Wrangler } from "./wrangler";

// Also used by doctor. No remote writes or manifest mutations here.
export async function inspectPages(w: Wrangler, m: Manifest, confirmation?: string) {
  if (w.accountId !== m.account_id) throw new CliError("Pages account differs from talorys.json.");
  const project = await w.pagesProject(m.pages_project_name);
  if (!project) {
    if (m.pages_creation_tag && !confirmation) return null;
    throw new CliError("Cannot find the original Pages project.", "Check the account and restore the original installation manifest.");
  }
  if ((m.pages_project_id && project.id !== m.pages_project_id) ||
      (m.public_url && m.public_url !== project.url) || (project.service && project.service !== m.worker_name)) {
    throw new CliError("The original Pages project identity, URL or binding differs.", "Stop and verify the account, Pages project and original talorys.json.");
  }
  if (m.steps.includes("pages") && project.service !== m.worker_name) {
    throw new CliError("Cannot verify the Pages AGENT service binding.", "Check the production binding and original Worker before retrying.");
  }
  if (m.pages_creation_tag && project.tag !== m.pages_creation_tag) {
    if (project.tag !== undefined || confirmation !== project.id) {
      throw new CliError("Cannot verify ownership of the pending Pages project.",
        project.tag !== undefined ? "The creation marker differs. Check the account and original manifest." :
        `Verify the creation in Cloudflare, account ${m.account_id}, project ${m.pages_project_name}, ${project.url}, ID ${project.id}. Only if this is your interrupted creation, retry with --confirm-pages-id ${project.id} to deploy over this project.`);
    }
  }
  if (confirmation && confirmation !== project.id) throw new CliError("The confirmed Pages ID differs from Cloudflare.");
  return project;
}

function pin(dir: string, m: Manifest, project: { id: string; url: string }) {
  m.pages_project_id = project.id;
  m.public_url = project.url;
  delete m.pages_creation_tag;
  writeManifest(dir, m);
}

// Run before other updates. Legacy manifests have no immutable identity.
// Check the active Worker installation separately before persisting a legacy pin.
export async function reconcilePages(w: Wrangler, dir: string, m: Manifest, deployed: boolean, confirmation?: string) {
  if (confirmation !== undefined && (!m.pages_creation_tag || !confirmation)) throw new CliError("--confirm-pages-id requires a pending Pages creation and exact project ID.");
  if (!deployed && !m.pages_creation_tag) return;
  const project = await inspectPages(w, m, confirmation);
  if (!project) return;
  if (!m.pages_creation_tag) {
    const matches = (await w.listPagesProjects()).filter(p => p.name === m.pages_project_name);
    if (matches.length !== 1 || !matches[0]!.domains.includes(project.url.slice(8))) throw new CliError("Cannot verify the original Pages URL.");
    if (!m.pages_project_id) {
      if (project.service !== m.worker_name) throw new CliError("Cannot verify the historical Pages AGENT binding.");
      // Keep the pin in memory until Worker identity, bindings and secrets
      // pass preflight. install persists it before making deployment changes.
      m.pages_project_id = project.id;
      m.public_url = project.url;
    }
  } else pin(dir, m, project);
}

export async function deployPages(w: Wrangler, dir: string, m: Manifest): Promise<string> {
  if (!m.pages_project_id) {
    if (await w.pagesProject(m.pages_project_name)) {
      throw new CliError("A Pages project appeared without confirmed ownership.", "Retry in the original installation directory to check its identity.");
    }
    m.pages_creation_tag ??= randomUUID();
    writeManifest(dir, m);
    const created = await w.pagesProject(m.pages_project_name, { tag: m.pages_creation_tag, compatibilityDate: COMPATIBILITY_DATE });
    if (!created) throw new CliError("Pages creation was not confirmed. Retry in this directory.");
    pin(dir, m, created);
  }
  await inspectPages(w, m);
  await w.deployPages(join(dir, "web"), m.pages_project_name, "dist");
  await inspectPages(w, m);
  return m.public_url!;
}
