import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "./errors";
import { generateAgentConfig, generatePagesConfig, toJsonc } from "./config";
import { MANIFEST_FILE } from "./manifest";

export interface TemplateInfo {
  version: string;
  built_at: string;
}

export function templatesDir(): string {
  if (process.env.TALORYS_TEMPLATES_DIR) return process.env.TALORYS_TEMPLATES_DIR;
  return join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
}

export function readTemplateInfo(dir = templatesDir()): TemplateInfo {
  const path = join(dir, "version.json");
  if (!existsSync(path)) {
    throw new CliError("This copy of create-talorys is missing its deployment templates.", "Reinstall with `npx create-talorys@latest`.");
  }
  return JSON.parse(readFileSync(path, "utf8")) as TemplateInfo;
}

/** A directory is safe to install into when it doesn't exist, is empty, or already holds a Talorys manifest. */
export function assertSafeTarget(dir: string): "new" | "existing" {
  if (!existsSync(dir)) return "new";
  if (existsSync(join(dir, MANIFEST_FILE))) return "existing";
  const entries = readdirSync(dir).filter((e) => e !== ".DS_Store");
  if (entries.length === 0) return "new";
  throw new CliError(
    `${dir} already exists and is not a Talorys installation.`,
    "Choose another directory with `--dir <path>` so nothing unrelated is overwritten.",
  );
}

export interface ScaffoldInput {
  accountId?: string;
  dir: string;
  workerName: string;
  pagesProjectName: string;
  installationId: string;
  version: string;
  timezone: string;
  agentName: string;
  semanticDefault?: boolean;
  filesBucketName?: string;
}

/**
 * Writes the deployable project: the prebuilt agent Worker bundle, the static
 * frontend with its Pages Function, and generated Wrangler configs.
 * Generated artifacts are replaced on every run; the manifest is left alone.
 */
export function scaffoldProject(input: ScaffoldInput, templates = templatesDir()): void {
  const { dir } = input;
  mkdirSync(join(dir, "agent"), { recursive: true });
  mkdirSync(join(dir, "web"), { recursive: true });

  cpSync(join(templates, "agent", "worker.js"), join(dir, "agent", "worker.js"));
  for (const sub of ["dist", "functions"]) {
    rmSync(join(dir, "web", sub), { recursive: true, force: true });
    cpSync(join(templates, "web", sub), join(dir, "web", sub), { recursive: true });
  }

  writeFileSync(
    join(dir, "agent", "wrangler.jsonc"),
    toJsonc(
      generateAgentConfig({
        workerName: input.workerName,
        accountId: input.accountId,
        installationId: input.installationId,
        version: input.version,
        timezone: input.timezone,
        agentName: input.agentName,
        semanticDefault: input.semanticDefault,
        filesBucketName: input.filesBucketName,
      }),
    ),
  );
  writeFileSync(
    join(dir, "web", "wrangler.jsonc"),
    toJsonc(generatePagesConfig({ pagesProjectName: input.pagesProjectName, workerName: input.workerName })),
  );
  writeFileSync(join(dir, ".gitignore"), ".wrangler/\nnode_modules/\n");
  writeFileSync(join(dir, "README.md"), projectReadme(input));
}

function projectReadme(input: ScaffoldInput): string {
  return `# Your Talorys deployment

This directory was created by \`create-talorys\` and identifies your deployment
(\`${input.installationId}\`). Keep it — it contains no secrets, but the
installer uses \`talorys.json\` to find your Cloudflare resources.

| Resource | Name |
| --- | --- |
| Agent Worker (private) | \`${input.workerName}\` |
| Pages project | \`${input.pagesProjectName}\` |${input.filesBucketName ? `\n| Files R2 bucket (private) | \`${input.filesBucketName}\` |` : ""}

Commands (run inside this directory):

- \`npx create-talorys@latest update\` — update in place (preserves existing data and Files choice)
- \`npx create-talorys@latest enable files\` — enable optional private R2 Files storage
- \`npx create-talorys@latest backup-files\` — stream a complete verified Files backup
- \`npx create-talorys@latest restore-files\` — stream a local Files backup back to Talorys
- \`npx create-talorys@latest status\` — show deployment status
- \`npx create-talorys@latest doctor\` — diagnose problems
- \`npx create-talorys@latest reset-password\` — set a new owner password

Your workspace data lives in a Durable Object inside your Cloudflare account${input.filesBucketName ? " (and file binaries in your private R2 bucket)" : ""}, not in this folder.
Use Settings → Privacy → Export in the app to download a backup.
`;
}
