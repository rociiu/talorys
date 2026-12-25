import { R2_DASHBOARD_URL } from "@talorys/shared/constants";
import { filesBucketName } from "../config";
import { CliError } from "../errors";
import { type Manifest, markStep, writeManifest } from "../manifest";
import type { Ui } from "../ui";
import type { Wrangler } from "../wrangler";

export const R2_PAYMENT_NOTICE = "Cloudflare requires a payment method for R2 even on the free tier.";
export const FILES_LATER = "You can skip Files now and enable it later with `npx create-talorys@latest enable files`.";
export const R2_BILLING_DISCLOSURE = [
  R2_PAYMENT_NOTICE,
  FILES_LATER,
  "• Core Talorys runs on the Workers Free plan without R2.",
  `• Files uses a private R2 Standard bucket in your account. Activate your R2 subscription at ${R2_DASHBOARD_URL}.`,
  "• Cloudflare R2 includes monthly free allowances (10 GB-month storage, 1M Class A ops, 10M Class B ops), shared account-wide across all buckets.",
  "• Account-wide usage exceeding Cloudflare's included allowances may incur charges. Talorys' local quota cannot guarantee a zero Cloudflare bill.",
  "• Your bucket stays private (no public URL or CDN). Disabling or updating never deletes your bucket or files.",
].join("\n");

export interface FilesProvisioningInput {
  dir: string;
  manifest: Manifest;
  wrangler: Wrangler;
  ui: Ui;
  /** Provision Files as part of this install, update, or `enable files`. */
  requestEnable: boolean;
  /** Billing disclosure was already acknowledged in the calling install/update flow. */
  billingAcknowledged?: boolean;
  /** Explicit non-interactive acknowledgment of R2 subscription & overage caveats. */
  acceptR2Billing?: boolean;
  /**
   * When true (first-time setup or optional upgrade, not explicit `enable files`),
   * declining billing or hitting an R2 permission/subscription denial allows continuing
   * the deployment without Files instead of blocking core setup/upgrades.
   */
  allowFallbackWithoutFiles?: boolean;
  /** Continue automatically with a warning when R2 access is denied during an optional upgrade. */
  autoFallbackOnR2Denied?: boolean;
}

function isR2AccessError(error: unknown): error is CliError {
  if (!(error instanceof CliError)) return false;
  const text = `${error.message}\n${error.hint ?? ""}\n${error.details ?? ""}`;
  return /permission|forbidden|unauthorized|not authorized|403|R2 is not enabled|enable R2|R2 subscription|activate R2/i.test(text);
}

/**
 * Explicit opt-in & idempotent reconciliation for the optional `FILES` R2 Standard bucket.
 *
 * Invariants:
 *  - Default installs and updates never require R2 or provision a bucket.
 *  - Enabling Files requires explicit billing disclosure acknowledgment (interactive or `--accept-r2-billing`).
 *  - Persists intended bucket name in `talorys.json` BEFORE bucket creation so interrupted runs resume safely.
 *  - Refuses to silently adopt an unrelated pre-existing bucket name on fresh opt-in.
 *  - Fails closed on update if a previously provisioned bucket is missing (never silently creates a blank replacement).
 */
export async function reconcileFilesCapability(input: FilesProvisioningInput): Promise<{ manifest: Manifest; bucketName?: string }> {
  const { dir, wrangler, ui } = input;
  let { manifest } = input;
  const previouslyEnabled = Boolean(manifest.files?.enabled);

  // Case 1: Files not requested and not previously enabled -> untouched default install/update.
  if (!previouslyEnabled && !input.requestEnable) {
    return { manifest };
  }

  // Case 2: Previously enabled & provisioned -> verify bucket still exists; fail closed if missing!
  if (previouslyEnabled && manifest.files?.provisioned) {
    const bucket = manifest.files.bucket_name;
    const exists = await ui.step(
      `Verifying Files R2 bucket (${bucket})`,
      () => wrangler.r2BucketExists(bucket),
      (ok) => (ok ? `Files R2 bucket verified (${bucket})` : `Files R2 bucket missing (${bucket})`),
    );
    if (!exists) {
      throw new CliError(
        `Previously configured R2 bucket "${bucket}" was not found in your Cloudflare account.`,
        "Refusing to automatically create a blank replacement bucket. Verify you are signed into the right Cloudflare account, restore the bucket, or update talorys.json explicitly.",
      );
    }
    return { manifest, bucketName: bucket };
  }

  // Case 3: Enabling Files for the first time (or resuming an interrupted bucket creation).
  const bucket = manifest.files?.bucket_name || filesBucketName(manifest.installation_id);
  const creationStarted = manifest.files?.bucket_name === bucket && manifest.files.creation_started;

  if (!manifest.files?.acknowledged_at && !input.billingAcknowledged) {
    ui.note(R2_BILLING_DISCLOSURE, "Cloudflare R2 disclosure");
    if (input.acceptR2Billing) {
      ui.info("Cloudflare R2 subscription and overage disclosure acknowledged via --accept-r2-billing.");
    } else if (!ui.interactive) {
      throw new CliError(
        "Enabling Files requires acknowledging the Cloudflare R2 subscription and overage disclosure.",
        `${R2_PAYMENT_NOTICE} Re-run interactively, or pass \`--accept-r2-billing\` to confirm non-interactively.`,
      );
    } else {
      const ok = await ui.confirm("Enable Files with a payment method on file and accept potential overage charges?", false);
      if (!ok) {
        if (input.allowFallbackWithoutFiles && !previouslyEnabled) {
          ui.warn("Cloudflare R2 billing acknowledgment declined. Continuing without Files. You can enable Files later with `npx create-talorys@latest enable files`.");
          const declined: Manifest = { ...manifest, files_declined: true };
          writeManifest(dir, declined);
          return { manifest: declined };
        }
        throw new CliError("Files setup cancelled. No R2 bucket was created and nothing was changed.");
      }
    }
  }

  let existsBefore: boolean;
  try {
    existsBefore = await ui.step(
      `Checking R2 bucket (${bucket})`,
      () => wrangler.r2BucketExists(bucket),
      (ok) => (ok ? `R2 bucket ${bucket} exists` : `R2 bucket ${bucket} does not exist yet`),
    );
  } catch (error) {
    // No creation has been attempted. Keep core installs/upgrades available when R2 is unavailable.
    if (input.allowFallbackWithoutFiles && !previouslyEnabled && isR2AccessError(error)) {
      if (input.autoFallbackOnR2Denied) {
        ui.warn(`${error.message} Continuing without Files. Activate R2 at ${R2_DASHBOARD_URL} and run \`npx create-talorys@latest enable files\` when ready.`);
        return { manifest };
      }
      if (ui.interactive) {
        ui.warn(`${error.message} Cloudflare R2 may not be activated or accessible for this login (${R2_DASHBOARD_URL}).`);
        const cont = await ui.confirm(
          "Continue installation without Files? You can enable Files later with `npx create-talorys@latest enable files`.",
          true,
        );
        if (cont) {
          ui.info("Continuing installation without Files.");
          return { manifest };
        }
      }
    }
    throw error;
  }

  if (existsBefore) {
    if (!creationStarted) {
      throw new CliError(
        `An R2 bucket named "${bucket}" already exists in this Cloudflare account, but was not created by this installation.`,
        "Refusing to adopt an existing bucket automatically to avoid mixing unrelated data.",
      );
    }
    ui.success(`Resuming with previously recorded R2 bucket ${bucket}`);
  } else {
    const cleanedManifest: Manifest = { ...manifest };
    delete cleanedManifest.files_declined;
    // Only a confirmed absence permits a subsequent retry to resume creation.
    manifest = {
      ...cleanedManifest,
      files: {
        enabled: true,
        bucket_name: bucket,
        provisioned: false,
        creation_started: true,
        acknowledged_at: manifest.files?.acknowledged_at ?? new Date().toISOString(),
      },
    };
    writeManifest(dir, manifest);

    try {
      await ui.step(
        `Creating private R2 bucket (${bucket})`,
        () => wrangler.createR2Bucket(bucket),
        () => `Private R2 bucket created (${bucket})`,
      );
    } catch (error) {
      // A definitive rejection gives us no claim to a future bucket of this name.
      // Keep the creation record on timeouts so an interrupted request can resume.
      if (isR2AccessError(error)) {
        writeManifest(dir, input.manifest);
        if (input.allowFallbackWithoutFiles && !previouslyEnabled) {
          if (input.autoFallbackOnR2Denied) {
            ui.warn(`Cloudflare rejected R2 bucket creation. Continuing without Files. Activate R2 at ${R2_DASHBOARD_URL} and run \`npx create-talorys@latest enable files\` when ready.`);
            return { manifest: input.manifest };
          }
          if (ui.interactive) {
            ui.warn(`Cloudflare rejected R2 bucket creation (${R2_DASHBOARD_URL}).`);
            const cont = await ui.confirm(
              "Continue installation without Files? You can enable Files later with `npx create-talorys@latest enable files`.",
              true,
            );
            if (cont) {
              ui.info("Continuing installation without Files.");
              return { manifest: input.manifest };
            }
          }
        }
      }
      throw error;
    }
  }

  const finalManifest: Manifest = { ...manifest };
  delete finalManifest.files_declined;
  manifest = markStep(
    dir,
    {
      ...finalManifest,
      files: {
        acknowledged_at: manifest.files?.acknowledged_at ?? new Date().toISOString(),
        enabled: true,
        bucket_name: bucket,
        provisioned: true,
      },
    },
    "r2-bucket",
  );
  return { manifest, bucketName: bucket };
}
