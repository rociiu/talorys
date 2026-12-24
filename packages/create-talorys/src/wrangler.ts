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

  private run(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.execFn(process.execPath, [this.bin, ...args], {
      ...opts,
      env: {
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
        FORCE_COLOR: "0",
        ...(this.accountId ? { CLOUDFLARE_ACCOUNT_ID: this.accountId } : {}),
        ...opts.env,
      },
    });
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
    if (out.includes("10007") || out.includes("not found") || out.includes("does not exist")) return false;
    throw explainWranglerFailure("Checking the Worker", `${r.stderr}\n${r.stdout}`);
  }

  /** Read the active version, not a draft. Never redeploy over an ambiguous Files binding. */
  async deployedFilesBucket(worker: string): Promise<string | null> {
    const status = await this.runOk("Checking active deployment", ["deployments", "status", "--name", worker, "--json"]);
    const deployment = parseJsonOutput<{ versions?: { version_id: string }[] }>(status.stdout);
    const id = deployment.versions?.[0]?.version_id;
    if (!id || deployment.versions?.length !== 1) {
      throw new CliError("Cannot determine a single active Worker version. Finish the deployment before updating.");
    }
    const view = await this.runOk("Checking deployed bindings", ["versions", "view", id, "--name", worker, "--json"]);
    const bindings = parseJsonOutput<{ resources?: { bindings?: { name: string; type: string; bucket_name?: string }[] } }>(view.stdout).resources?.bindings;
    if (!Array.isArray(bindings)) throw new CliError("Unable to verify deployed Worker bindings.");
    const files = bindings.find((b) => b.name === "FILES");
    if (!files) return null;
    if (files.type !== "r2_bucket" || !files.bucket_name) throw new CliError("Unexpected deployed FILES binding. Check the Worker before updating.");
    return files.bucket_name;
  }

  async listSecrets(workerName: string): Promise<string[]> {
    const r = await this.run(["secret", "list", "--name", workerName, "--format", "json"], { timeoutMs: 120_000 });
    if (r.code !== 0) {
      const out = `${r.stderr}\n${r.stdout}`.toLowerCase();
      if (out.includes("10007") || out.includes("not found")) return [];
      throw explainWranglerFailure("Reading Worker secret names", `${r.stderr}\n${r.stdout}`);
    }
    return parseJsonOutput<{ name: string }[]>(r.stdout).map((s) => s.name);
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
    return rows.map((row) => ({
      name: row["Project Name"] ?? "",
      domains: (row["Project Domains"] ?? "")
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean),
    }));
  }

  async createPagesProject(name: string, cwd: string, compatibilityDate: string): Promise<void> {
    await this.runOk(
      "Creating the Pages project",
      ["pages", "project", "create", name, "--production-branch", "main", "--compatibility-date", compatibilityDate],
      { cwd },
    );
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
    if (out.includes("10006") || out.includes("not found") || out.includes("does not exist") || out.includes("no such bucket")) {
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
