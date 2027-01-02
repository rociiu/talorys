import { credentials, authHeaders, requestJson, type Credentials } from "./cloudflare-http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { type Exec, type ExecOptions, type ExecResult, exec as defaultExec } from "./exec";
import { CliError, explainWranglerFailure, sanitize } from "./errors";

export interface CloudflareAccount {
  id: string;
  name: string;
}

export interface WhoAmI {
  loggedIn: boolean;
  authType?: string;
  email?: string;
  accounts: CloudflareAccount[];
}

interface WorkerInfo {
  id: string;
  name: string;
  tags?: string[];
  subdomain?: { enabled?: boolean; previews_enabled?: boolean };
}

export interface PagesProject {
  name: string;
  domains: string[];
}

/** Locates the Wrangler CLI shipped as a dependency of create-talorys. */
export function resolveWranglerBin(): string {
  if (process.env.TALORYS_WRANGLER_BIN) return process.env.TALORYS_WRANGLER_BIN;
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("wrangler/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin: string | Record<string, string> };
  const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin.wrangler ?? Object.values(pkg.bin)[0]!);
  return join(dirname(pkgPath), bin);
}

/** Extracts the JSON document from CLI output that may contain warnings around it. */
export function parseJsonOutput<T>(stdout: string): T {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Try each line that begins a JSON document (warnings such as "[WARNING]" may precede it).
    const lines = trimmed.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*[[{]/.test(lines[i]!)) continue;
      try {
        return JSON.parse(lines.slice(i).join("\n")) as T;
      } catch {
        for (let j = lines.length; j > i; j--) {
          try {
            return JSON.parse(lines.slice(i, j).join("\n")) as T;
          } catch {
            /* keep trying shorter spans */
          }
        }
      }
    }
    throw new Error("No JSON in output");
  }
}

/**
 * Typed wrapper around the Wrangler CLI. All calls use argument arrays and
 * disable telemetry. Secrets are passed through stdin only.
 */
export class Wrangler {
  accountId: string | null = null;

  constructor(
    private readonly execFn: Exec = defaultExec,
    private readonly bin: string = resolveWranglerBin(),
  ) {}

  private async run(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const execute = () => this.execFn(process.execPath, [this.bin, ...args], {
      ...opts,
      env: {
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
        FORCE_COLOR: "0",
        ...(this.accountId ? { CLOUDFLARE_ACCOUNT_ID: this.accountId } : {}),
        ...opts.env,
      },
    });
    const first = await execute();
    // A lost write response requires reconciliation. Only retry known metadata reads.
    const command = args.slice(0, 3).join(" ");
    const read = /^(whoami |deployments (list|status) |versions view |secret list |pages project list$|r2 bucket (list|info)$)/.test(command);
    if (read && first.code !== 0 && /fetch failed|ECONNRESET|EAI_AGAIN|ETIMEDOUT/i.test(first.stderr)) {
      await new Promise(resolve => setTimeout(resolve, 500));
      return execute();
    }
    return first;
  }

  private async runOk(action: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const result = await this.run(args, { timeoutMs: 5 * 60_000, ...opts });
    if (result.code !== 0) throw explainWranglerFailure(action, `${result.stderr}\n${result.stdout}`);
    return result;
  }

  async version(): Promise<string> {
    const r = await this.run(["--version"], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new CliError("The bundled Wrangler CLI could not start.", "Reinstall with `npx create-talorys@latest`.", sanitize(r.stderr, 3));
    return r.stdout.trim().split("\n").pop()!.trim();
  }

  async whoami(): Promise<WhoAmI> {
    const r = await this.run(["whoami", "--json"], { timeoutMs: 60_000 });
    if (r.code !== 0) return { loggedIn: false, accounts: [] };
    try {
      const parsed = parseJsonOutput<WhoAmI>(r.stdout);
      return { ...parsed, accounts: parsed.accounts ?? [] };
    } catch {
      return { loggedIn: false, accounts: [] };
    }
  }

  /** Opens Cloudflare's OAuth flow in the browser (interactive). */
  async login(): Promise<void> {
    const r = await this.run(["login"], { interactive: true, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) {
      throw new CliError("Cloudflare login did not complete.", "Re-run the installer and approve access in the browser window that opens.");
    }
  }

  async workerExists(name: string): Promise<boolean> {
    const r = await this.run(["deployments", "list", "--name", name, "--json"], { timeoutMs: 120_000 });
    if (r.code === 0) return true;
    const out = `${r.stderr}\n${r.stdout}`.toLowerCase();
    if (out.includes("10007")) return false;
    throw explainWranglerFailure("Checking the Worker", `${r.stderr}\n${r.stdout}`);
  }

  private async authentication(): Promise<Credentials> {
    // Wrangler owns credential precedence and refreshes expired OAuth tokens.
    // Never route this command through runOk: its output is confidential.
    let value: unknown;
    try {
      const auth = await this.run(["auth", "token", "--json"], { timeoutMs: 60_000, env: { WRANGLER_LOG: "error" } });
      if (auth.code !== 0) throw new Error();
      value = parseJsonOutput<unknown>(auth.stdout);
    } catch {
      throw new CliError("Unable to obtain Cloudflare credentials.", "Check the network and selected credentials. Renew expired browser login with wrangler login.");
    }
    return credentials(value);
  }

  private async workerRequest(name: string, action: "read" | "create" | "disable" = "read", tag?: string): Promise<WorkerInfo | null> {
    if (!this.accountId || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new CliError("Invalid Worker or account.");
    const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/workers`;
    const subdomain = { enabled: false, previews_enabled: false };
    const path = action === "disable" ? `scripts/${name}/subdomain` : action === "create" ? "workers" : `workers/${name}`;
    const body = action === "create" ? { name, tags: [tag], subdomain } : action === "disable" ? subdomain : undefined;
    const { response, data } = await requestJson(`${base}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { ...authHeaders(await this.authentication()), "content-type": "application/json", "Cloudflare-Workers-Script-Api-Date": "2025-08-01" },
      body: JSON.stringify(body),
    }) as { response: Response; data: { success: boolean; result?: WorkerInfo; errors?: { code: number }[] } };
    if (action === "read" && response.status === 404 && data?.success === false && Array.isArray(data.errors) && data.errors.some(e => e?.code === 10007)) return null;
    if (action === "disable" && response.ok && data?.success === true) return null;
    const worker = data?.result;
    if (!response.ok || data?.success !== true || !worker || typeof worker.id !== "string" || !worker.id || worker.name !== name) {
      throw new CliError(`Cannot confirm Worker identity (HTTP ${response.status}).`, "Check Workers Scripts permissions and the installation account.");
    }
    return worker;
  }

  async createPrivateWorker(name: string, tag: string): Promise<string> {
    if (!tag.trim()) throw new CliError("Invalid Worker creation tag.");
    const worker = await this.workerRequest(name, "create", tag);
    if (!worker) throw new CliError("Worker creation failed.");
    return worker.id;
  }

  async privateWorker(name: string, id?: string, pendingTag?: string, repair?: (problem: string) => boolean): Promise<string | null> {
    const worker = await this.workerRequest(name);
    if (!worker) {
      if (id) throw new CliError("The recorded Worker is missing. Check the installation account before retrying.");
      return null;
    }
    if ((id && id !== worker.id) || (pendingTag && !worker.tags?.includes(pendingTag))) {
      throw new CliError("Worker identity differs from talorys.json. Check the installation before retrying.");
    }
    const unsafe = [
      worker.subdomain?.enabled !== false && "workers.dev",
      worker.subdomain?.previews_enabled !== false && "Preview URLs",
    ].filter(Boolean);
    if (unsafe.length) {
      const message = `Cannot confirm disabled ${unsafe.join(" and ")} for the backend.`;
      const known = typeof worker.subdomain?.enabled === "boolean" && typeof worker.subdomain.previews_enabled === "boolean";
      if (!id || !known || !repair?.(message)) {
        throw new CliError(message, `Check ${name} in Workers & Pages → Settings → Domains & Routes. Disable workers.dev and Preview URLs, then run doctor and retry.`);
      }
      await this.workerRequest(name, "disable");
      return this.privateWorker(name, id);
    }
    return worker.id;
  }

  async hasDeployment(name: string): Promise<boolean> {
    const result = await this.runOk("Checking Worker deployments", ["deployments", "list", "--name", name, "--json"]);
    const deployments = parseJsonOutput<unknown>(result.stdout);
    if (!Array.isArray(deployments) || deployments.some(d => typeof d?.id !== "string" || !d.id)) throw new CliError("Cannot confirm Worker deployment history.");
    return deployments.length > 0;
  }

  /** Read the active version, not a draft. Never redeploy over an ambiguous Files binding. */
  async deployedFilesBucket(worker: string, installationId?: string): Promise<string | null> {
    const status = await this.runOk("Checking active deployment", ["deployments", "status", "--name", worker, "--json"]);
    const deployment = parseJsonOutput<{ versions?: { version_id: string }[] }>(status.stdout);
    const id = deployment.versions?.[0]?.version_id;
    if (!id || deployment.versions?.length !== 1) {
      throw new CliError("Cannot determine a single active Worker version. Finish the deployment before updating.");
    }
    const view = await this.runOk("Checking deployed bindings", ["versions", "view", id, "--name", worker, "--json"]);
    const bindings = parseJsonOutput<{ resources?: { bindings?: { name: string; type: string; text?: string; bucket_name?: string }[] } }>(view.stdout).resources?.bindings;
    if (!Array.isArray(bindings) || bindings.some(b => !b?.name || !b.type)) throw new CliError("Unable to verify deployed Worker bindings.");
    if (installationId && (!bindings.some(b => b.name === "TALORYS_INSTALLATION_ID" && b.type === "plain_text" && b.text === installationId)
        || !bindings.some(b => b.name === "TalorysAgent" && b.type === "durable_object_namespace"))) {
      throw new CliError("Cannot confirm the active installation ID and Durable Object binding. Check the Worker before updating.");
    }
    if (new Set(bindings.map(b => b.name)).size !== bindings.length) throw new CliError("Ambiguous Worker bindings.");
    const files = bindings.find((b) => b.name === "FILES");
    if (!files) return null;
    if (files.type !== "r2_bucket" || !files.bucket_name) throw new CliError("Unexpected deployed FILES binding. Check the Worker before updating.");
    return files.bucket_name;
  }

  async listSecrets(workerName: string): Promise<string[]> {
    const r = await this.run(["secret", "list", "--name", workerName, "--format", "json"], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new CliError("Cannot verify existing Worker secrets.", "Check Workers Scripts permissions and retry. Existing credentials were left unchanged.");
    const entries = parseJsonOutput<{ name: string }[]>(r.stdout);
    if (!Array.isArray(entries) || entries.some(s => typeof s?.name !== "string" || !s.name.trim())) throw new CliError("Invalid Worker secret list.");
    return entries.map(s => s.name);
  }

  /** Uploads secrets via stdin so values never touch disk or process arguments. */
  async putSecrets(workerName: string, secrets: Record<string, string>): Promise<void> {
    await this.runOk("Storing Cloudflare secrets", ["secret", "bulk", "--name", workerName], { input: JSON.stringify(secrets) });
  }

  async deployWorker(configPath: string): Promise<{ versionId: string | null }> {
    const r = await this.runOk("Deploying the agent Worker", ["deploy", "--config", configPath]);
    const versionId = r.stdout.match(/Current Version ID:\s*([0-9a-f-]{36})/i)?.[1] ?? null;
    return { versionId };
  }

  async listPagesProjects(): Promise<PagesProject[]> {
    const r = await this.runOk("Listing Pages projects", ["pages", "project", "list", "--json"], { timeoutMs: 120_000 });
    const rows = parseJsonOutput<Record<string, string>[]>(r.stdout);
    if (!Array.isArray(rows) || rows.some(row => !row?.["Project Name"] || typeof row["Project Domains"] !== "string")) {
      throw new CliError("Cannot verify Pages project names and domains.");
    }
    return rows.map((row) => ({
      name: row["Project Name"] ?? "",
      domains: (row["Project Domains"] ?? "")
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean),
    }));
  }

  async pagesProject(name: string, create?: { tag: string; compatibilityDate: string }) {
    if (!this.accountId || !/^[a-z0-9-]+$/.test(name)) throw new CliError("Invalid Pages project or account.");
    const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/pages/projects`;
    const config = create && { compatibility_date: create.compatibilityDate };
    const { response, data } = await requestJson(create ? base : base + "/" + name, {
      method: create ? "POST" : "GET",
      headers: { ...authHeaders(await this.authentication()), "content-type": "application/json" },
      body: create && JSON.stringify({
        name, production_branch: "main",
        deployment_configs: {
          production: { ...config, env_vars: { TALORYS_CREATION_TAG: { type: "plain_text", value: create.tag } } },
          preview: config,
        },
      }),
    }, 30_000, "Pages") as { response: Response; data: {
      success: boolean; errors?: { code: number }[];
      result?: { name: string; id: string; subdomain: string; deployment_configs?: { production?: {
        env_vars?: { TALORYS_CREATION_TAG?: { value?: string } }; services?: { AGENT?: { service?: string } };
      } } };
    } };
    if (!create && response.status === 404 && data?.success === false && Array.isArray(data.errors) &&
      data.errors.length === 1 && data.errors[0]?.code === 8000007) return null;
    const p = data?.result;
    if (!response.ok || data?.success !== true || p?.name !== name || typeof p.id !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(p.id) || typeof p.subdomain !== "string" || !/^[a-z0-9-]+\.pages\.dev$/.test(p.subdomain)) {
      throw new CliError(`Cannot confirm Pages project identity (HTTP ${response.status}).`, "Check Pages permissions and retry in the same directory.");
    }
    const production = p.deployment_configs?.production;
    return { id: p.id, url: "https://" + p.subdomain, tag: production?.env_vars?.TALORYS_CREATION_TAG?.value,
      service: production?.services?.AGENT?.service };
  }

  async deployPages(cwd: string, projectName: string, outputDir: string): Promise<{ deploymentUrl: string | null }> {
    const r = await this.runOk(
      "Deploying Cloudflare Pages",
      ["pages", "deploy", outputDir, "--project-name", projectName, "--branch", "main", "--commit-dirty=true", "--commit-message", "Talorys deploy"],
      { cwd, timeoutMs: 10 * 60_000 },
    );
    const deploymentUrl = r.stdout.match(/https:\/\/[a-z0-9.-]+\.pages\.dev/i)?.[0] ?? null;
    return { deploymentUrl };
  }

  /** Non-inference check that a Workers AI model exists in the catalog. */
  async modelAvailable(model: string): Promise<boolean | null> {
    const r = await this.run(["ai", "models", "schema", model], { timeoutMs: 120_000 });
    if (r.code === 0) return true;
    const out = `${r.stderr}\n${r.stdout}`.toLowerCase();
    if (out.includes("not found") || out.includes("no such model") || out.includes("invalid model")) return false;
    return null; // Unknown (e.g. missing AI read scope); not fatal.
  }

  /** Lists R2 buckets visible in the selected Cloudflare account. */
  async listR2Buckets(): Promise<string[]> {
    const r = await this.runOk("Listing R2 buckets", ["r2", "bucket", "list"], { timeoutMs: 120_000 });
    const names: string[] = [];
    // Try JSON first, then parse Wrangler's text table/key-value output (`name: <bucket>`).
    try {
      const parsed = parseJsonOutput<unknown>(r.stdout);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object" && "name" in item && typeof (item as { name: unknown }).name === "string") {
            names.push((item as { name: string }).name);
          }
        }
        return names;
      }
    } catch {
      /* fall back to line parser */
    }
    for (const line of r.stdout.split("\n")) {
      const m = /^\s*name:\s*([a-z0-9][a-z0-9-]{1,62})\s*$/i.exec(line);
      if (m) names.push(m[1]!);
    }
    return names;
  }

  /** Checks whether a specific R2 bucket exists in the selected Cloudflare account. */
  async r2BucketExists(name: string): Promise<boolean> {
    const r = await this.run(["r2", "bucket", "info", name], { timeoutMs: 120_000 });
    if (r.code === 0) return true;
    const out = `${r.stderr}\n${r.stdout}`.toLowerCase();
    if (out.includes("10006")) {
      return false;
    }
    // Fallback to list if info subcommand is unavailable on an older Wrangler version.
    if (out.includes("unknown argument") || out.includes("unknown command")) {
      const buckets = await this.listR2Buckets();
      return buckets.includes(name);
    }
    throw explainWranglerFailure("Checking the R2 bucket", `${r.stderr}\n${r.stdout}`);
  }

  /** Creates a dedicated private R2 Standard bucket in the owner's Cloudflare account. */
  async createR2Bucket(name: string): Promise<void> {
    await this.runOk("Creating the R2 bucket", ["r2", "bucket", "create", name], { timeoutMs: 120_000 });
  }
}
