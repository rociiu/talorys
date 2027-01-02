import { exclusive } from "./lock";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_MODEL } from "@talorys/shared/constants";
import { CliError } from "./errors";
import { COMPATIBILITY_DATE, detectTimezone, filesBucketName, generateInstallationId, type ResourceNames, resourceNames } from "./config";
import { type Manifest, markStep, readManifest, writeManifest } from "./manifest";
import { checkNodeVersion, detectGlobalClis } from "./requirements";
import { assertSafeTarget, readTemplateInfo, scaffoldProject, templatesDir } from "./scaffold";
import { buildOwnerSecrets, EVENT_SECRET, generatePushKeys, generateSessionSecret, MCP_SECRET, PASSWORD_SECRET, PUSH_SECRETS, REQUIRED_SECRETS, SESSION_SECRET, validatePassword } from "./secrets";
import { FILES_LATER, R2_BILLING_DISCLOSURE, R2_PAYMENT_NOTICE, reconcileFilesCapability } from "./capabilities/files";
import type { Ui } from "./ui";
import { type FetchLike, type CheckResult, verifyDeployment } from "./verify";
import type { CloudflareAccount, Wrangler, WhoAmI } from "./wrangler";
import type { Exec } from "./exec";

export interface InstallOptions {
  dir: string;
  yes?: boolean;
  disableWorkerUrls?: boolean;
  accountId?: string;
  agentName?: string;
  /** Non-interactive password (TALORYS_OWNER_PASSWORD). Never logged. */
  password?: string;
  /** `--semantic` / `--no-semantic`; unset asks interactively (default No). */
  semantic?: boolean;
  /** `--files` / `--no-files`; unset keeps default (off on fresh install, optional prompt on first update, preserved when provisioned). */
  files?: boolean;
  /** `--accept-r2-billing`: explicit non-interactive acknowledgment of R2 subscription & overage caveats. */
  acceptR2Billing?: boolean;
  /** True when invoked via `create-talorys enable files`. */
  explicitEnableFiles?: boolean;
  /** "install" accepts new or existing directories; "update" requires an existing installation. */
  mode?: "install" | "update";
  verifyTimeoutMs?: number;
}

export interface Deps {
  ui: Ui;
  wrangler: Wrangler;
  fetch?: FetchLike;
  exec?: Exec;
  templates?: string;
}

// ---------- Reusable steps ----------

export async function ensureAuthenticated(deps: Deps, allowLogin = true): Promise<WhoAmI> {
  const { ui, wrangler } = deps;
  let who = await ui.step("Checking Cloudflare authentication", () => wrangler.whoami(), (w) =>
    w.loggedIn ? `Cloudflare authentication verified${w.email ? ` (${w.email})` : ""}` : "Not signed in to Cloudflare yet",
  );
  if (!who.loggedIn) {
    if (!allowLogin || !ui.interactive || process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_KEY) {
      throw new CliError("Not authenticated with Cloudflare.", "Run interactively to sign in through the browser, or set CLOUDFLARE_API_TOKEN.");
    }
    ui.info("Opening Cloudflare in your browser so you can authorize this installer…");
    await wrangler.login();
    who = await wrangler.whoami();
    if (!who.loggedIn) throw new CliError("Cloudflare login did not complete.", "Re-run the installer and approve access in the browser.");
    ui.success(`Cloudflare authentication verified${who.email ? ` (${who.email})` : ""}`);
  }
  if (who.accounts.length === 0) {
    throw new CliError(
      "No Cloudflare accounts are visible to this login.",
      "Sign in with a user that belongs to an account, or use an API token with Account Settings:Read.",
    );
  }
  return who;
}

export async function chooseAccount(ui: Ui, accounts: CloudflareAccount[], preferredId?: string): Promise<CloudflareAccount> {
  if (preferredId) {
    const match = accounts.find((a) => a.id === preferredId);
    if (!match) {
      throw new CliError(
        `Account ${preferredId} is not accessible with the current Cloudflare login.`,
        "Sign in as a user with access to that account (`npx wrangler logout`, then re-run), or pass a different --account-id.",
      );
    }
    return match;
  }
  if (accounts.length === 1) return accounts[0]!;
  if (!ui.interactive) {
    throw new CliError("Multiple Cloudflare accounts are available.", `Pass --account-id. Options: ${accounts.map((a) => `${a.name} (${a.id})`).join(", ")}`);
  }
  return ui.select(
    "Choose your Cloudflare account",
    accounts.map((a) => ({ value: a, label: a.name, hint: a.id })),
  );
}

/** Generates names that collide with no existing Worker or Pages project in the account. */
export async function allocateNames(wrangler: Wrangler, attempts = 5, nextId: () => string = () => generateInstallationId()): Promise<ResourceNames> {
  const projects = await wrangler.listPagesProjects();
  for (let i = 0; i < attempts; i++) {
    const names = resourceNames(nextId());
    if (projects.some((p) => p.name === names.pagesProjectName)) continue;
    if (await wrangler.workerExists(names.workerName)) continue;
    return names;
  }
  throw new CliError("Could not find unused resource names.", "Re-run the installer.");
}

async function askPassword(ui: Ui, provided?: string): Promise<string> {
  if (provided !== undefined) {
    const problem = validatePassword(provided);
    if (problem) throw new CliError(`TALORYS_OWNER_PASSWORD is too weak: ${problem}`);
    return provided;
  }
  if (!ui.interactive) {
    throw new CliError("An owner password is required.", "Run interactively, or provide it via the TALORYS_OWNER_PASSWORD environment variable.");
  }
  for (;;) {
    const password = await ui.password("Set your owner password", validatePassword);
    const again = await ui.password("Confirm your owner password");
    if (password === again) return password;
    ui.warn("The passwords did not match. Please try again.");
  }
}

async function confirmPages(wrangler: Wrangler, projectName: string, url: string) {
  const project = (await wrangler.listPagesProjects()).find(p => p.name === projectName);
  if (!project?.domains.some(d => `https://${d.replace(/^https?:\/\//, "")}` === url)) {
    throw new CliError("Cannot confirm the original Pages project and URL. Check the account and talorys.json before updating.");
  }
}

async function deployPages(deps: Deps, dir: string, manifest: Manifest): Promise<string> {
  const { wrangler } = deps;
  const { pages_project_name: projectName, public_url: original } = manifest;
  const webDir = join(dir, "web");
  if (original) {
    await confirmPages(wrangler, projectName, original);
    await wrangler.deployPages(webDir, projectName, "dist");
    return original;
  }
  const projects = await wrangler.listPagesProjects();
  if (projects.some(p => p.name === projectName)) {
    throw new CliError("A Pages project exists without a confirmed URL in talorys.json.",
      "Confirm ownership in Cloudflare and restore the original manifest before retrying. No existing Pages project was overwritten.");
  }
  await wrangler.createPagesProject(projectName, webDir, COMPATIBILITY_DATE);
  const project = (await wrangler.listPagesProjects()).find(p => p.name === projectName);
  const domain = project?.domains.find(d => d.endsWith(".pages.dev"));
  if (!domain) {
    throw new CliError(
      "Cloudflare did not report a pages.dev domain for the project.",
      `Check the "${projectName}" project in the Cloudflare dashboard, then re-run the installer.`,
    );
  }
  const url = `https://${domain.replace(/^https?:\/\//, "")}`;
  // Record ownership before uploading. A lost deploy response must reuse this exact project.
  writeManifest(dir, { ...manifest, public_url: url });
  await wrangler.deployPages(webDir, projectName, "dist");
  return url;
}

export function formatChecks(checks: CheckResult[]): string {
  return checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`).join("\n");
}

// ---------- Install / update ----------

/**
 * Idempotent install. A rerun in the same directory reconciles existing
 * resources (no duplicate Workers or Pages projects, no data deletion, no
 * re-prompting for a password that's already configured).
 */
export async function install(opts: InstallOptions, deps: Deps): Promise<Manifest> {
  return exclusive(opts.dir, () => installLocked(opts, deps));
}

async function installLocked(opts: InstallOptions, deps: Deps): Promise<Manifest> {
  const { ui, wrangler } = deps;
  const dir = resolve(opts.dir);
  const templates = deps.templates ?? templatesDir();

  ui.intro("◆ Welcome to Talorys", "Your personal AI agent, powered by your Cloudflare account.");

  const template = await ui.step("Checking system requirements", async () => {
    checkNodeVersion();
    return readTemplateInfo(templates);
  }, (t) => `System requirements OK (Node ${process.versions.node}, Talorys ${t.version})`);

  await ui.step("Detecting Cloudflare CLI", async () => {
    const [bundled, global] = await Promise.all([wrangler.version(), detectGlobalClis(deps.exec)]);
    return { bundled, global };
  }, ({ bundled, global }) =>
    `Cloudflare CLI detected (bundled Wrangler ${bundled}${global.length ? `; also found ${global.map((g) => `${g.name} ${g.version ?? ""}`.trim()).join(", ")}` : ""})`,
  );

  if (opts.acceptR2Billing && opts.files === undefined && !opts.explicitEnableFiles) {
    throw new CliError("Use --accept-r2-billing with --files or the enable files command.");
  }
  const target = assertSafeTarget(dir);
  let manifest = target === "existing" ? readManifest(dir) : null;
  if (opts.mode === "update" && !manifest) {
    throw new CliError(`No Talorys installation found in ${dir}.`, "Run this inside your Talorys directory, or pass --dir.");
  }
  if (manifest) ui.info(`Found installation ${manifest.installation_id} — ${opts.mode === "update" ? "updating" : "resuming"} safely. Existing data is never deleted.`);

  const who = await ensureAuthenticated(deps, !opts.yes);

  const agentName =
    manifest?.agent_name ??
    opts.agentName ??
    (ui.interactive && !opts.yes
      ? await ui.text("Choose your agent name", {
          initial: "Talorys",
          validate: (v) => (v.trim().length > 0 && v.trim().length <= 60 ? undefined : "1–60 characters"),
        })
      : "Talorys");

  // A flag always decides; otherwise resumed installs and updates keep the recorded answer.
  const semanticDefault =
    opts.semantic ??
    (manifest
      ? (manifest.semantic ?? false)
      : ui.interactive && !opts.yes
        ? await ui.confirm(
            "Enable semantic recall? Finds memories by meaning using Workers AI embeddings (up to 500/day). You can change this later in Settings.",
            false,
          )
        : false);

  if (manifest && opts.accountId && opts.accountId !== manifest.account_id) throw new CliError("Account differs from talorys.json.");
  const account = await chooseAccount(ui, who.accounts, manifest?.account_id ?? opts.accountId);
  wrangler.accountId = account.id;
  ui.success(`Using Cloudflare account ${account.name}`);

  const names: ResourceNames = manifest
    ? { installationId: manifest.installation_id, workerName: manifest.worker_name, pagesProjectName: manifest.pages_project_name }
    : await ui.step("Reserving resource names", () => allocateNames(wrangler), (n) => `Resource names reserved (${n.installationId})`);

  const expected = resourceNames(names.installationId);
  if (names.workerName !== expected.workerName || names.pagesProjectName !== expected.pagesProjectName) {
    throw new CliError("Resource names differ from this installation. Restore the original talorys.json.");
  }
  const deployed = manifest?.status === "deployed" || !!manifest?.public_url || !!manifest?.steps.includes("pages");
  if (manifest?.public_url) await confirmPages(wrangler, names.pagesProjectName, manifest.public_url);
  const repair = opts.disableWorkerUrls ? (message: string) => {
    ui.warn(`${message} Disabling both URLs for ${names.workerName} as requested.`);
    return true;
  } : undefined;
  const existingId = manifest ? await wrangler.privateWorker(names.workerName, manifest.worker_id, manifest.worker_creation_tag, repair) : null;
  const workerExists = existingId !== null && await wrangler.hasDeployment(names.workerName);
  if (manifest && existingId && !manifest.worker_id && !manifest.worker_creation_tag && !workerExists) {
    throw new CliError("Cannot verify ownership of an unrecorded empty Worker. Check the installation before retrying.");
  }
  if ((deployed || manifest?.deployment_version || manifest?.steps.includes("worker")) && !workerExists) throw new CliError("The recorded deployment is missing. Check the installation before retrying.");
  if (manifest && existingId) {
    manifest.worker_id = existingId;
    delete manifest.worker_creation_tag;
  }
  // Settings can connect R2 without access to the owner's local talorys.json.
  if (workerExists && manifest) {
    const bucket = await wrangler.deployedFilesBucket(names.workerName, names.installationId);
    // Legacy manifests can omit public_url. Only recover it after matching the
    // active installation ID and its existing, uniquely named Pages project.
    if (deployed && !manifest.public_url) {
      const projects = (await wrangler.listPagesProjects()).filter(p => p.name === names.pagesProjectName);
      const domains = projects[0]?.domains.filter(d => d.endsWith(".pages.dev"));
      if (projects.length !== 1 || domains?.length !== 1) throw new CliError("Cannot verify the original Pages URL.");
      manifest.public_url = "https://" + domains[0]!.replace(/^https?:\/\//, "");
    }
    if (bucket && bucket !== (manifest.files?.bucket_name ?? filesBucketName(names.installationId))) {
      throw new CliError("The deployed FILES bucket does not match this installation. Check talorys.json before updating.");
    }
    if (bucket && !manifest.files?.provisioned) {
      delete manifest.files_declined;
      manifest.files = { enabled: true, provisioned: true, bucket_name: bucket };
      ui.info(`Preserving Files storage connected in Settings (${bucket}).`);
    }
  }
  const existingSecrets = workerExists ? await wrangler.listSecrets(names.workerName) : [];
  const missingSecrets = REQUIRED_SECRETS.filter((s) => !existingSecrets.includes(s) && !(s === PASSWORD_SECRET && existingSecrets.includes("OWNER_PASSWORD")));
  if ((deployed || manifest?.steps.includes("secrets")) && missingSecrets.length) {
    throw new CliError("Cannot verify existing owner credentials. Check the Worker secrets before retrying.");
  }
  if (PUSH_SECRETS.filter(s => existingSecrets.includes(s)).length === 1) {
    throw new CliError("Incomplete Web Push key pair. Restore the missing key before updating.");
  }
  // Existing push keys are kept: replacing them would silently disconnect every subscribed device.
  const needsPushKeys = PUSH_SECRETS.some((s) => !existingSecrets.includes(s));
  // Likewise the MCP credential key: replacing it would make every stored MCP token unreadable.
  const needsMcpKey = !existingSecrets.includes(MCP_SECRET);
  // Likewise the Event credential key: replacing it would make stored GitHub webhook signing secrets unreadable.
  const needsEventKey = !existingSecrets.includes(EVENT_SECRET);
  const password = missingSecrets.includes(PASSWORD_SECRET) ? await askPassword(ui, opts.password) : null;

  const updating = opts.mode === "update";
  const explicitEnable = Boolean(opts.explicitEnableFiles);
  const existingProvisioned = Boolean(manifest?.files?.provisioned);
  const existingFilesEnabled = Boolean(manifest?.files?.enabled);

  if (opts.files === false && opts.acceptR2Billing) {
    throw new CliError("Cannot combine --no-files with --accept-r2-billing.");
  }
  if (opts.files === false && (existingProvisioned || existingFilesEnabled)) {
    ui.warn(
      `Existing Files R2 bucket (${manifest!.files!.bucket_name}) is preserved and never deleted by updates. To pause new uploads without deleting stored files, switch off Files in Settings → Integrations.`,
    );
  }

  const requestFiles = explicitEnable || opts.files === true;
  let includeFiles = false;
  let billingAcknowledged = false;
  let acceptedDuringUpdate = false;
  let markFilesDeclined = opts.files === false && !existingProvisioned && !existingFilesEnabled;

  const needsFirstTimeConsent =
    (requestFiles || existingFilesEnabled) && !manifest?.files?.acknowledged_at && !existingProvisioned;
  if (needsFirstTimeConsent && !billingAcknowledged && !opts.acceptR2Billing) {
    if (opts.yes || !ui.interactive) {
      throw new CliError(
        "Enabling Files requires acknowledging the Cloudflare R2 subscription and overage disclosure.",
        `${R2_PAYMENT_NOTICE} Re-run interactively, or pass \`--accept-r2-billing\` to confirm non-interactively.`,
      );
    }
    ui.note(R2_BILLING_DISCLOSURE, "Cloudflare R2 disclosure");
    const ok = await ui.confirm(
      "Enable Files with a payment method on file and accept potential overage charges?",
      false,
    );
    if (ok) {
      billingAcknowledged = true;
      includeFiles = true;
    } else if (explicitEnable) {
      throw new CliError("Files setup cancelled. No R2 bucket was created and nothing was changed.");
    } else {
      ui.warn(
        "Cloudflare R2 billing acknowledgment declined. Continuing without Files. You can enable Files later with `npx create-talorys@latest enable files`.",
      );
      includeFiles = false;
      markFilesDeclined = true;
    }
  }

  let filesEnabledRequested = Boolean(
    existingProvisioned
      || existingFilesEnabled
      || (requestFiles && !markFilesDeclined)
      || includeFiles,
  );
  const offerFilesOnUpdate =
    updating && !explicitEnable && opts.files === undefined && !filesEnabledRequested && !manifest?.files_declined;

  if (!opts.yes && ui.interactive) {
    ui.note(
      [
        `Account        ${account.name}`,
        `Agent Worker   ${names.workerName} (private, no public URL)`,
        `Pages project  ${names.pagesProjectName}`,
        `AI             Cloudflare Workers AI (${DEFAULT_MODEL})`,
        `Storage        SQLite-backed Durable Object${filesEnabledRequested ? ` + private R2 bucket (${manifest?.files?.bucket_name ?? filesBucketName(names.installationId)})` : ""}`,
        `Semantic recall  ${semanticDefault ? "on" : "off"}`,
        ...(offerFilesOnUpdate
          ? []
          : [
              `Files (R2)     ${filesEnabledRequested ? "enabled (R2 requires a payment method even on the free tier, and overages may incur charges)" : "off (no R2 bucket provisioned)"}`,
            ]),
        ...(filesEnabledRequested || offerFilesOnUpdate
          ? []
          : [`Plan           Workers Free without R2. ${R2_PAYMENT_NOTICE}`, FILES_LATER]),
      ].join("\n"),
      manifest ? "Update" : "Deployment plan",
    );
    if (offerFilesOnUpdate && manifest) {
      ui.note(R2_BILLING_DISCLOSURE, "Optional capability: private Files storage (Cloudflare R2)");
      const choice = await ui.select("Confirm update?", [
        { value: "skip", label: "Update without Files", hint: "Default — skip now and enable later" },
        { value: "files", label: "Update with Files", hint: "R2 requires a payment method even on the free tier" },
        { value: "cancel", label: "Cancel" },
      ]);
      if (choice === "cancel") throw new CliError("Update cancelled. Nothing was changed.");
      if (choice === "files") {
        const acknowledged = await ui.confirm(
          "Enable Files during this update with a payment method on file and accept potential overage charges?",
          false,
        );
        if (acknowledged) {
          includeFiles = true;
          billingAcknowledged = true;
          acceptedDuringUpdate = true;
          filesEnabledRequested = true;
        } else {
          ui.warn(
            "Cloudflare R2 billing acknowledgment declined. Continuing update without Files. You can enable Files later with `npx create-talorys@latest enable files`.",
          );
          includeFiles = false;
          markFilesDeclined = true;
        }
      } else {
        ui.info("Updating without Files. To enable it later, run `npx create-talorys@latest enable files`.");
        includeFiles = false;
        markFilesDeclined = true;
      }
    } else if (!(await ui.confirm(manifest ? "Confirm update?" : "Confirm deployment?"))) {
      throw new CliError("Deployment cancelled. Nothing was changed.");
    }
  } else if (offerFilesOnUpdate) {
    ui.info(`Keeping Files off. ${R2_PAYMENT_NOTICE} ${FILES_LATER} For unattended setup, pass --files --accept-r2-billing.`);
  }

  const timezone = manifest?.timezone ?? detectTimezone();
  const now = new Date().toISOString();
  if (!manifest) {
    mkdirSync(dir, { recursive: true });
    manifest = {
      manifest_version: 1,
      installation_id: names.installationId,
      account_id: account.id,
      account_name: account.name,
      worker_name: names.workerName,
      pages_project_name: names.pagesProjectName,
      public_url: null,
      deployment_version: null,
      agent_name: agentName,
      timezone,
      semantic: semanticDefault,
      ...(markFilesDeclined ? { files_declined: true } : {}),
      status: "provisioning",
      steps: [],
      created_at: now,
      updated_at: now,
    };
    writeManifest(dir, manifest);
  } else {
    manifest = {
      ...manifest,
      semantic: semanticDefault,
      ...(markFilesDeclined ? { files_declined: true } : {}),
      status: "provisioning",
    };
    writeManifest(dir, manifest);
  }

  try {
    const filesResult = await reconcileFilesCapability({
      dir,
      manifest,
      wrangler,
      ui,
      requestEnable: Boolean((requestFiles && !markFilesDeclined) || includeFiles),
      billingAcknowledged,
      acceptR2Billing: opts.acceptR2Billing,
      allowFallbackWithoutFiles: !explicitEnable,
      autoFallbackOnR2Denied: acceptedDuringUpdate,
    });
    manifest = filesResult.manifest;
    const filesBucket = filesResult.bucketName;

    await ui.step("Creating personal agent", async () =>
      scaffoldProject(
        {
          dir,
          workerName: names.workerName,
          pagesProjectName: names.pagesProjectName,
          installationId: names.installationId,
          version: template.version,
          timezone,
          agentName,
          semanticDefault,
          accountId: account.id,
          filesBucketName: filesBucket,
        },
        templates,
      ),
    );
    manifest = markStep(dir, manifest, "scaffold");

    await ui.step("Configuring Workers AI", () => wrangler.modelAvailable(DEFAULT_MODEL), (available) =>
      available === false
        ? `Workers AI configured — warning: ${DEFAULT_MODEL} was not found; choose another model in Settings → AI`
        : `Workers AI configured (${DEFAULT_MODEL}${available === null ? ", availability not verifiable with this login" : ""})`,
    );

    if (!manifest.worker_id) {
      const creationTag = (manifest.worker_creation_tag ??= `talorys-${randomUUID()}`);
      writeManifest(dir, manifest);
      manifest.worker_id = await ui.step(
        "Creating private agent Worker",
        () => wrangler.createPrivateWorker(names.workerName, creationTag),
        () => "Private agent Worker created (workers.dev and Preview URLs disabled)",
      );
      delete manifest.worker_creation_tag;
      writeManifest(dir, manifest);
    }
    const workerId = manifest.worker_id;
    const verifyPrivacy = (phase: string) =>
      ui.step(
        `Verifying Worker privacy (${phase})`,
        () => wrangler.privateWorker(names.workerName, workerId),
        () => `Worker privacy verified (${phase})`,
      );
    await verifyPrivacy("before deployment");

    // The first deploy creates the SQLite Durable Object namespace via the v1 migration.
    // Later deploys keep it (migrations are append-only), so data survives upgrades.
    await ui.step(
      workerExists ? "Updating agent backend" : "Provisioning persistent storage and deploying agent backend",
      () => wrangler.deployWorker(join(dir, "agent", "wrangler.jsonc")),
      () => "Agent backend deployed (private Worker + SQLite Durable Object)",
    );
    await verifyPrivacy("after deployment");
    manifest = markStep(dir, { ...manifest, deployment_version: template.version }, "worker");

    const pushKeys = needsPushKeys ? await generatePushKeys() : {};
    const extraSecrets: Record<string, string> = {
      ...pushKeys,
      ...(needsMcpKey ? { [MCP_SECRET]: generateSessionSecret() } : {}),
      ...(needsEventKey ? { [EVENT_SECRET]: generateSessionSecret() } : {}),
    };
    if (missingSecrets.length > 0) {
      await ui.step("Configuring authentication", async () => {
        const secrets = password !== null
          ? await buildOwnerSecrets(password, { includeSessionSecret: missingSecrets.includes(SESSION_SECRET) })
          : { [SESSION_SECRET]: generateSessionSecret() };
        await wrangler.putSecrets(names.workerName, { ...secrets, ...extraSecrets });
      }, () => "Authentication configured (password hashed locally; secrets stored as Cloudflare secrets)");
    } else {
      ui.success("Authentication already configured — owner password unchanged");
      if (needsPushKeys || needsMcpKey || needsEventKey) {
        await ui.step("Adding new keys", () => wrangler.putSecrets(names.workerName, extraSecrets),
          () => `${[needsPushKeys && "Push notification keys", needsMcpKey && "MCP credential key", needsEventKey && "Event signing-secret key"].filter(Boolean).join(", ")} created (stored as Cloudflare secrets)`);
      }
    }
    await verifyPrivacy("before Pages");
    manifest = markStep(dir, manifest, "secrets");

    const beforePages = manifest;
    const publicUrl = await ui.step("Deploying Cloudflare Pages", () => deployPages(deps, dir, beforePages), (url) => `Cloudflare Pages deployed (${url})`);
    manifest = markStep(dir, { ...manifest, public_url: publicUrl }, "pages");

    const checks = await ui.step(
      "Checking deployment health",
      // TALORYS_TEST_VERIFY_ORIGIN exists only for the packaged-CLI test, which cannot reach a real pages.dev site.
      (update) => verifyDeployment(process.env.TALORYS_TEST_VERIFY_ORIGIN ?? publicUrl, { fetch: deps.fetch, timeoutMs: opts.verifyTimeoutMs, onWait: update }),
      (c) => (c.every((x) => x.ok) ? "Frontend and backend connected; deployment healthy" : "Health checks did not pass"),
    );
    if (!checks.every((c) => c.ok)) {
      throw new CliError(
        "The deployment did not pass its health checks yet.",
        "New pages.dev sites can take a few minutes to become reachable. Re-run the same command to resume; nothing will be duplicated.",
        formatChecks(checks),
      );
    }
    manifest = markStep(dir, { ...manifest, status: "deployed" }, "verified");
  } catch (error) {
    const latest = readManifest(dir) ?? manifest;
    writeManifest(dir, { ...latest, status: "failed" });
    throw error;
  }

  ui.note(
    [
      `${agentName} is ready!`,
      "",
      "URL:",
      manifest.public_url ?? "",
      "",
      "Owner: Single-user mode",
      "AI Provider: Cloudflare Workers AI",
      `Storage: Cloudflare Durable Objects${manifest.files?.enabled ? ` + R2 (${manifest.files.bucket_name})` : ""}`,
      "",
      manifest.files?.enabled
        ? "Files: Enabled (private R2 Standard bucket)"
        : "Default mode: Workers Free (Files optional — run `npx create-talorys@latest enable files` later to add R2 storage)",
      "",
      `Project directory: ${dir}`,
    ].join("\n"),
    "Talorys is ready",
  );
  ui.outro("Open your agent and start chatting.");
  return manifest;
}

// ---------- Password reset ----------

export async function resetPassword(opts: { dir: string; password?: string }, deps: Deps): Promise<void> {
  return exclusive(opts.dir, () => resetLocked(opts, deps));
}

async function resetLocked(opts: { dir: string; password?: string }, deps: Deps): Promise<void> {
  const { ui, wrangler } = deps;
  const dir = resolve(opts.dir);
  const manifest = existsSync(dir) ? readManifest(dir) : null;
  if (!manifest) throw new CliError(`No Talorys installation found in ${dir}.`, "Run this inside your Talorys directory, or pass --dir.");
  ui.intro("◆ Reset Talorys owner password");
  const who = await ensureAuthenticated(deps);
  const account = await chooseAccount(ui, who.accounts, manifest.account_id);
  wrangler.accountId = account.id;
  const workerId = await wrangler.privateWorker(manifest.worker_name, manifest.worker_id, manifest.worker_creation_tag);
  if (!workerId) {
    throw new CliError(`The Worker ${manifest.worker_name} was not found in ${account.name}.`, "Run `npx create-talorys@latest` to finish installation.");
  }
  if (!(await wrangler.hasDeployment(manifest.worker_name))) {
    throw new CliError(`The Worker ${manifest.worker_name} has no deployment yet.`, "Run `npx create-talorys@latest` to finish installation.");
  }
  await wrangler.deployedFilesBucket(manifest.worker_name, manifest.installation_id);
  const password = await askPassword(ui, opts.password);
  await ui.step("Updating owner password", async () => {
    const secrets = await buildOwnerSecrets(password, { includeSessionSecret: false });
    await wrangler.putSecrets(manifest.worker_name, secrets);
  }, () => "Owner password updated. All devices were signed out.");
  ui.outro(manifest.public_url ? `Sign in again at ${manifest.public_url}` : "Done.");
}
