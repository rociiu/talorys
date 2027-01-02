import { inspectPages } from "./pages";
import { exitCodeForCompletion } from "@talorys/shared";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CancelledError, CliError } from "./errors";
import { backupFilesCli, restoreFilesCli, type BackupCliResult, type RestoreCliResult } from "./backup-files";
import { formatChecks, install, resetPassword, ensureAuthenticated, type Deps } from "./install";
import { MANIFEST_FILE, readManifest } from "./manifest";
import { checkNodeVersion, detectGlobalClis } from "./requirements";
import { readTemplateInfo } from "./scaffold";
import { PUSH_SECRETS, REQUIRED_SECRETS } from "./secrets";
import { ClackUi, type Ui } from "./ui";
import { runChecks } from "./verify";
import { Wrangler } from "./wrangler";

const HELP = `create-talorys — deploy Talorys, your personal AI agent, to your own Cloudflare account.

Usage
  npx create-talorys@latest [directory]     Install (or safely resume an interrupted install)
  npx create-talorys@latest update          Update in place (preserves existing data and Files choice)
  npx create-talorys@latest enable files    Enable optional private R2 Files storage on an existing install
  npx create-talorys@latest backup-files    Stream a complete verified Files backup to a local folder
  npx create-talorys@latest restore-files   Stream a local Files backup folder back to Talorys
  npx create-talorys@latest status          Show deployment status and health
  npx create-talorys@latest doctor          Diagnose common problems
  npx create-talorys@latest reset-password  Set a new owner password (signs out all devices)

Options
  --dir <path>                Installation directory (default: ./talorys, or the current directory if it is one)
  --out <path>                Destination folder for backup-files (default: ./talorys-files-backup)
  --from <path>               Source folder for restore-files (default: ./talorys-files-backup)
  --url <url>                 Deployment URL override for backup-files / restore-files
  --allow-partial             Exit 0 instead of 2 when backup-files / restore-files finishes partially (warnings still shown)
  --confirm-pages-id <id>   Confirm a verified interrupted Pages creation without a marker
  --disable-worker-urls       Disable workers.dev and Preview URLs on the recorded Worker before update
  --account-id <id>           Cloudflare account to use
  --name <name>               Agent name (default: Talorys)
  --semantic / --no-semantic  Turn semantic recall on or off without asking (default No; update keeps the last answer)
  --files / --no-files        Opt in to or skip optional R2 Files storage (default off on fresh installs; existing buckets are always preserved)
  --accept-r2-billing         Accept possible overage charges for unattended setup. R2 requires a payment method even on the free tier.
  -y, --yes                   Skip confirmation prompts
  -h, --help                  Show this help
  -v, --version               Show version

Backup / Restore Exit Codes
  0   Complete (all records and binaries verified or legitimately reused; or partial with --allow-partial)
  1   Failed (hard error, invalid manifest/parts, or zero-progress failure)
  2   Partial / incomplete (missing binaries, unresolved conflicts, integrity errors, or skipped links)

Environment
  TALORYS_OWNER_PASSWORD   Owner password for non-interactive installs (never logged)
  CLOUDFLARE_API_TOKEN     Use an API token instead of browser login
`;

const COMMANDS = new Set(["install", "update", "enable", "backup-files", "restore-files", "status", "doctor", "reset-password", "help"]);

function defaultDir(positional?: string): string {
  if (positional) return resolve(positional);
  if (existsSync(join(process.cwd(), MANIFEST_FILE))) return process.cwd();
  return resolve("talorys");
}

async function status(dir: string, deps: Deps): Promise<number> {
  const manifest = readManifest(dir);
  if (!manifest) throw new CliError(`No Talorys installation found in ${dir}.`, "Run `npx create-talorys@latest` to install.");
  deps.ui.intro("◆ Talorys status");
  deps.ui.note(
    [
      `Installation   ${manifest.installation_id}`,
      `Status         ${manifest.status}`,
      `Version        ${manifest.deployment_version ?? "unknown"}`,
      `Account        ${manifest.account_name ?? manifest.account_id}`,
      `Worker         ${manifest.worker_name}`,
      `Pages project  ${manifest.pages_project_name}`,
      `Files (R2)     ${manifest.files?.enabled ? `enabled (${manifest.files.bucket_name})` : "not recorded locally — check Settings → Integrations"}`,
      `URL            ${manifest.public_url ?? "(not deployed yet)"}`,
    ].join("\n"),
  );
  if (!manifest.public_url) return 1;
  const checks = await deps.ui.step("Checking health", () => runChecks(manifest.public_url!, deps.fetch ?? fetch));
  deps.ui.note(formatChecks(checks), "Health");
  deps.ui.outro(checks.every((c) => c.ok) ? "Healthy." : "Unhealthy — try `npx create-talorys@latest doctor`.");
  return checks.every((c) => c.ok) ? 0 : 1;
}

async function doctor(dir: string, deps: Deps): Promise<number> {
  const { ui, wrangler } = deps;
  ui.intro("◆ Talorys doctor");
  const problems: string[] = [];
  try {
    checkNodeVersion();
    ui.success(`Node.js ${process.versions.node}`);
  } catch (e) {
    problems.push((e as Error).message);
    ui.error((e as Error).message);
  }
  try {
    ui.success(`Bundled Wrangler ${await wrangler.version()}; templates ${readTemplateInfo().version}`);
  } catch (e) {
    problems.push((e as Error).message);
    ui.error((e as Error).message);
  }
  for (const g of await detectGlobalClis()) ui.info(`Global ${g.name} ${g.version ?? ""} (not required)`);
  const manifest = readManifest(dir);
  if (!manifest) {
    ui.warn(`No ${MANIFEST_FILE} in ${dir}. Run this inside your Talorys directory.`);
    ui.outro(problems.length ? "Problems found." : "Environment OK.");
    return problems.length ? 1 : 0;
  }
  const who = await ensureAuthenticated(deps, false);
  const account = who.accounts.find((a) => a.id === manifest.account_id);
  if (!account) {
    problems.push("The installation's Cloudflare account is not accessible with the current login.");
    ui.error(problems.at(-1)!);
  } else {
    wrangler.accountId = account.id;
    ui.success(`Account ${account.name}`);
    let filesBucket = manifest.files?.bucket_name;
    let workerId: string | null = null;
    let workerCheckFailed = false;
    try {
      workerId = await wrangler.privateWorker(manifest.worker_name, manifest.worker_id, manifest.worker_creation_tag);
    } catch (e) {
      workerCheckFailed = true;
      const err = e instanceof CliError ? e : new CliError(e instanceof Error ? e.message : String(e));
      problems.push(err.message);
      ui.error(err.message);
      if (err.hint) ui.info(err.hint);
    }
    if (workerId) {
      ui.success("Backend workers.dev URL disabled");
      ui.success("Backend Preview URLs disabled");
      if (!(await wrangler.hasDeployment(manifest.worker_name))) {
        problems.push("Private Worker has no deployment yet. Re-run the installer to resume.");
        ui.error(problems.at(-1)!);
      } else {
        filesBucket ??= (await wrangler.deployedFilesBucket(manifest.worker_name)) ?? undefined;
        ui.success(`Worker ${manifest.worker_name} exists`);
        const secrets = await wrangler.listSecrets(manifest.worker_name);
        const missing = REQUIRED_SECRETS.filter((s) => !secrets.includes(s) && !(s === "OWNER_PASSWORD_HASH" && secrets.includes("OWNER_PASSWORD")));
        if (missing.length) {
          problems.push(`Missing secrets: ${missing.join(", ")} — re-run the installer to configure them.`);
          ui.error(problems.at(-1)!);
        } else ui.success("Owner secrets configured");
        // Optional, so not a problem: the app works without push.
        if (PUSH_SECRETS.some((s) => !secrets.includes(s))) ui.warn("Push notification keys are not set — run `npx create-talorys@latest update` to add them.");
      }
    } else if (!workerCheckFailed) {
      problems.push(`Worker ${manifest.worker_name} not found — re-run the installer to deploy it.`);
      ui.error(problems.at(-1)!);
    }
    try {
      const project = await inspectPages(wrangler, manifest);
      if (!project || manifest.pages_creation_tag) throw new CliError("Pages creation pending. Resume the installation.");
      ui.success(`Pages project ${manifest.pages_project_name} exists`);
      if (!manifest.pages_project_id) ui.warn("Pages ID not yet pinned. Update to verify and record it.");
    } catch (error) {
      problems.push((error as Error).message);
      ui.error(problems.at(-1)!);
      if (error instanceof CliError && error.hint) ui.info(error.hint);
    }
    if (filesBucket) {
      if (await wrangler.r2BucketExists(filesBucket)) {
        ui.success(`Files R2 bucket ${filesBucket} exists`);
      } else {
        problems.push(`Files R2 bucket ${filesBucket} not found in account ${account.name}.`);
        ui.error(problems.at(-1)!);
      }
    } else {
      ui.info("Files (R2) is optional and not enabled — run `npx create-talorys@latest enable files` to enable it.");
    }
  }
  if (manifest.public_url) {
    const checks = await runChecks(manifest.public_url, deps.fetch ?? fetch);
    for (const c of checks) (c.ok ? ui.success : ui.error).call(ui, `${c.name}: ${c.detail}`);
    if (!checks.every((c) => c.ok)) problems.push("Health checks failed.");
  }
  ui.outro(problems.length ? `${problems.length} problem(s) found. Re-running \`npx create-talorys@latest\` in this directory fixes most of them safely.` : "Everything looks good.");
  return problems.length ? 1 : 0;
}

export interface MainOverrides {
  ui?: Ui;
  wrangler?: Wrangler;
  fetch?: typeof fetch;
  password?: string;
}

function formatBackupSummary(res: BackupCliResult): string {
  const c = res.counters;
  const lines = [
    `Status                ${res.status}`,
    `Format                v${res.formatVersion} (${c.metadataPartsExported}/${c.metadataPartsTotal} metadata part(s))`,
    `Exported              ${c.exported}`,
    `Reused (verified)     ${c.reused}`,
    `Known missing source  ${c.knownMissingSource}`,
    `Unexpected 404 (R2)   ${c.unexpectedMissingR2}`,
    `Checksum/size errors  ${c.integrityMismatches}`,
    `Failed transfers      ${c.failedTransfers}`,
    `Unverified            ${c.unverified}`,
    ...(c.cancelled ? ["Cancelled             yes"] : []),
  ];
  const sampleIssues = [
    ...res.details.unexpectedMissingR2.map((x) => `404: ${x}`),
    ...res.details.integrityMismatches.map((x) => `integrity: ${x}`),
    ...res.details.failedTransfers.map((x) => `transfer: ${x}`),
  ];
  if (sampleIssues.length > 0) lines.push("", ...sampleIssues.slice(0, 10));
  return lines.join("\n");
}

function formatRestoreSummary(res: RestoreCliResult): string {
  const c = res.counters;
  const lines = [
    `Status                ${res.status}`,
    `Format                v${res.formatVersion} (${c.metadataPartsUploaded}/${c.metadataPartsTotal} metadata part(s))`,
    `Files imported        ${c.filesImported}`,
    `Folders imported      ${c.foldersImported}`,
    `Links imported        ${c.linksImported}`,
    `Restored              ${c.restored}`,
    `Reused                ${c.reused}`,
    `Known missing source  ${c.knownMissingSource}`,
    `Missing local binary  ${c.missingLocal}`,
    `Checksum/size errors  ${c.integrityMismatches}`,
    `Failed transfers      ${c.failedTransfers}`,
    `Version conflicts     ${c.conflicts}`,
    `Skipped links         ${c.skippedLinks}`,
    `Unverified            ${c.unverified}`,
    ...(c.cancelled ? ["Cancelled             yes"] : []),
  ];
  const sampleIssues = [
    ...res.details.integrityMismatches.map((x) => `integrity: ${x}`),
    ...res.details.failedTransfers.map((x) => `transfer: ${x}`),
    ...res.details.conflicts.map((x) => `conflict: ${x.version_id} (${x.reason})`),
    ...res.details.missingLocal.map((x) => `missing local: ${x}.bin`),
  ];
  if (sampleIssues.length > 0) lines.push("", ...sampleIssues.slice(0, 10));
  return lines.join("\n");
}

function reportBackupWarnings(ui: Ui, res: BackupCliResult): void {
  const c = res.counters;
  if (c.knownMissingSource > 0) ui.warn(`${c.knownMissingSource} version(s) were already marked missing in the source library.`);
  if (c.unexpectedMissingR2 > 0) ui.warn(`${c.unexpectedMissingR2} ready version(s) were unexpectedly missing from R2 (HTTP 404).`);
  if (c.integrityMismatches > 0) ui.warn(`${c.integrityMismatches} binary download(s) failed SHA-256 or byte-size verification.`);
  if (c.failedTransfers > 0) ui.warn(`${c.failedTransfers} binary download(s) failed to transfer.`);
  if (c.unverified > 0) ui.warn(`${c.unverified} binary download(s) lacked a SHA-256 checksum and could not be verified.`);
  if (c.cancelled) ui.warn("Backup was interrupted before all items finished.");
}

function reportRestoreWarnings(ui: Ui, res: RestoreCliResult): void {
  const c = res.counters;
  if (c.metadataPartsUploaded < c.metadataPartsTotal) {
    ui.warn(`Only ${c.metadataPartsUploaded} of ${c.metadataPartsTotal} metadata part(s) were uploaded; re-run to resume failed or missing parts.`);
  }
  if (c.knownMissingSource > 0) ui.warn(`${c.knownMissingSource} version(s) were already missing in the source backup.`);
  if (c.missingLocal > 0) ui.warn(`${c.missingLocal} required local .bin file(s) were missing from the backup folder.`);
  if (c.integrityMismatches > 0) ui.warn(`${c.integrityMismatches} binary upload(s) failed SHA-256 or byte-size verification.`);
  if (c.failedTransfers > 0) ui.warn(`${c.failedTransfers} binary upload(s) failed to transfer.`);
  if (c.conflicts > 0) ui.warn(`${c.conflicts} version conflict(s) prevented overwriting existing local versions.`);
  if (c.skippedLinks > 0) ui.warn(`${c.skippedLinks} entity link(s) were skipped because their target or version was unavailable.`);
  if (c.unverified > 0) ui.warn(`${c.unverified} legacy version(s) were restored without a SHA-256 checksum.`);
  if (c.cancelled) ui.warn("Restore was interrupted before all items finished.");
}

export async function main(argv = process.argv.slice(2), overrides: MainOverrides = {}): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      out: { type: "string" },
      from: { type: "string" },
      url: { type: "string" },
      "allow-partial": { type: "boolean" },
      "account-id": { type: "string" },
      name: { type: "string" },
      semantic: { type: "boolean" },
      "no-semantic": { type: "boolean" },
      files: { type: "boolean" },
      "confirm-pages-id": { type: "string" },
      "disable-worker-urls": { type: "boolean" },
      "no-files": { type: "boolean" },
      "accept-r2-billing": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${readTemplateInfo().version}\n`);
    return 0;
  }
  const semantic = values["no-semantic"] ? false : values.semantic;
  const files = values["no-files"] ? false : values.files;
  const allowPartial = Boolean(values["allow-partial"]);
  const [first, second, third] = positionals;
  const command = first && COMMANDS.has(first) ? first : "install";
  const dirArg =
    values.dir
    ?? (command === "enable"
      ? third
      : command === "install"
        ? (first && !COMMANDS.has(first) ? first : second)
        : second);
  const dir = defaultDir(dirArg);
  if (command === "help") {
    process.stdout.write(HELP);
    return 0;
  }

  const ui = overrides.ui ?? new ClackUi();
  const deps: Deps = { ui, wrangler: overrides.wrangler ?? new Wrangler(), ...(overrides.fetch ? { fetch: overrides.fetch } : {}) };
  const password = overrides.password ?? process.env.TALORYS_OWNER_PASSWORD;

  try {
    if (values.semantic && values["no-semantic"]) throw new CliError("Pass either --semantic or --no-semantic, not both.");
    if (values.files && values["no-files"]) throw new CliError("Pass either --files or --no-files, not both.");
    if (values["no-files"] && values["accept-r2-billing"]) throw new CliError("Cannot combine --no-files with --accept-r2-billing.");
    switch (command) {
      case "install":
      case "update":
        await install(
          {
            dir,
            yes: values.yes,
            confirmPagesId: values["confirm-pages-id"],
            disableWorkerUrls: values["disable-worker-urls"],
            accountId: values["account-id"],
            agentName: values.name,
            semantic,
            files,
            acceptR2Billing: values["accept-r2-billing"],
            password,
            mode: command,
          },
          deps,
        );
        return 0;
      case "enable": {
        if (second !== "files") {
          throw new CliError(
            `Unknown feature "${second ?? ""}".`,
            "Currently supported: `npx create-talorys@latest enable files`.",
          );
        }
        if (values["no-files"]) {
          throw new CliError("Cannot pass --no-files to `enable files`.");
        }
        await install(
          {
            dir,
            yes: values.yes,
            confirmPagesId: values["confirm-pages-id"],
            disableWorkerUrls: values["disable-worker-urls"],
            accountId: values["account-id"],
            agentName: values.name,
            semantic,
            files: true,
            explicitEnableFiles: true,
            acceptR2Billing: values["accept-r2-billing"],
            password,
            mode: "update",
          },
          deps,
        );
        return 0;
      }
      case "backup-files": {
        ui.intro("◆ Talorys Files backup");
        const res = await backupFilesCli(
          {
            dir,
            targetDir: values.out ?? "./talorys-files-backup",
            url: values.url,
            password,
            fetch: overrides.fetch,
          },
          ui,
        );
        ui.note(formatBackupSummary(res), "Backup summary");
        reportBackupWarnings(ui, res);
        if (res.status === "complete") {
          ui.outro("Backup complete.");
        } else if (res.status === "partial") {
          ui.outro(
            allowPartial
              ? "Backup incomplete (partial — accepted via --allow-partial). Review warnings above."
              : "Backup incomplete (partial) — review warnings above and re-run to complete.",
          );
        } else {
          ui.error("Backup failed.");
          ui.outro("Backup failed — resolve the errors above and re-run.");
        }
        return exitCodeForCompletion(res.status, { allowPartial });
      }
      case "restore-files": {
        ui.intro("◆ Talorys Files restore");
        const res = await restoreFilesCli(
          {
            dir,
            targetDir: values.from ?? "./talorys-files-backup",
            url: values.url,
            password,
            fetch: overrides.fetch,
          },
          ui,
        );
        ui.note(formatRestoreSummary(res), "Restore summary");
        reportRestoreWarnings(ui, res);
        if (res.status === "complete") {
          ui.outro("Restore complete.");
        } else if (res.status === "partial") {
          ui.outro(
            allowPartial
              ? "Restore incomplete (partial — accepted via --allow-partial). Review warnings above."
              : "Restore incomplete (partial) — review warnings above and re-run to complete.",
          );
        } else {
          ui.error("Restore failed.");
          ui.outro("Restore failed — resolve the errors above and re-run.");
        }
        return exitCodeForCompletion(res.status, { allowPartial });
      }
      case "reset-password":
        await resetPassword({ dir, password }, deps);
        return 0;
      case "status":
        return await status(dir, deps);
      case "doctor":
        return await doctor(dir, deps);
    }
  } catch (error) {
    if (error instanceof CancelledError) {
      ui.outro("Cancelled. Re-run the same command at any time to continue — it resumes safely.");
      return 130;
    }
    if (error instanceof CliError) {
      ui.error(error.message);
      if (error.details) ui.note(error.details, "Details");
      if (error.hint) ui.info(error.hint);
      ui.outro("Setup did not finish. No data was deleted.");
      return 1;
    }
    ui.error(error instanceof Error ? error.message : String(error));
    ui.outro("Unexpected error. Re-run to resume; please report persistent failures on GitHub.");
    return 1;
  }
  return 0;
}

const isDirectRun = process.argv[1] && /create-talorys|cli\.(js|ts)$/.test(process.argv[1]);
if (isDirectRun && !process.env.VITEST) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
