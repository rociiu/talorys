import { filesBucketName } from "../config";
import { CliError } from "../errors";
import { type Manifest, markStep, writeManifest } from "../manifest";
import type { Ui } from "../ui";
import type { Wrangler } from "../wrangler";

export const R2_BILLING_DISCLOSURE = [
  "Files is optional and uses Cloudflare R2 Standard storage in your own Cloudflare account.",
  "• Core Talorys runs on the Cloudflare Workers Free plan with no R2 bucket required.",
  "• Enabling Files requires an active Cloudflare R2 subscription on your account (separate from Workers Free).",
  "• Cloudflare R2 includes monthly free allowances (10 GB-month storage, 1M Class A ops, 10M Class B ops), shared account-wide across all buckets.",
  "• Account-wide usage exceeding Cloudflare's included allowances may incur charges. Talorys' local quota cannot guarantee a zero Cloudflare bill.",
  "• Your bucket stays private (no public URL or CDN). Disabling or updating never deletes your bucket or files.",
].join("\n");

export interface FilesProvisioningInput {
  dir: string;
  manifest: Manifest;
  wrangler: Wrangler;
  ui: Ui;
  /** Provision Files as part of this install or update. */
  requestEnable: boolean;
  /** The owner selected the combined upgrade after seeing the R2 disclosure. */
  acceptedDuringUpdate: boolean;
  /** Explicit non-interactive acknowledgment of R2 subscription & overage caveats. */
  acceptR2Billing?: boolean;
}

/**
 * Explicit opt-in & idempotent reconciliation for the optional `FILES` R2 Standard bucket.
 *
 * Invariants:
 *  - Default installs never require R2 or provision a bucket.
 *  - Enabling Files requires explicit billing disclosure acknowledgment (interactive or `--accept-r2-billing`).
 *  - Persists intended bucket name in `talorys.json` BEFORE bucket creation so interrupted runs resume safely.
 *  - Refuses to silently adopt an unrelated pre-existing bucket name on fresh opt-in.
 *  - Fails closed on update if a previously provisioned bucket is missing (never silently creates a blank replacement).
 */
export async function reconcileFilesCapability(input: FilesProvisioningInput): Promise<{ manifest: Manifest; bucketName?: string }> {
  const { dir, wrangler, ui } = input;
  let { manifest } = input;
  const previouslyEnabled = Boolean(manifest.files?.enabled);

  // Case 1: Files not requested and not previously enabled -> untouched default install.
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

  if (!manifest.files?.acknowledged_at && !input.acceptedDuringUpdate) {
    ui.note(R2_BILLING_DISCLOSURE, "Cloudflare R2 disclosure");
    if (input.acceptR2Billing) {
      ui.info("Cloudflare R2 subscription and overage disclosure acknowledged via --accept-r2-billing.");
    } else if (!ui.interactive) {
      throw new CliError(
        "Enabling Files requires acknowledging the Cloudflare R2 subscription and overage disclosure.",
        "Re-run interactively, or pass `--accept-r2-billing` to confirm non-interactively.",
      );
    } else {
      const ok = await ui.confirm("I understand R2 requires a Cloudflare R2 subscription and may incur overage charges. Enable Files?", false);
      if (!ok) {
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
    // No creation has been attempted. Keep the core update available to accounts
    // without R2, but never drop an existing binding or mask explicit setup errors.
    if (!input.acceptedDuringUpdate || previouslyEnabled || !(error instanceof CliError)) throw error;
    ui.warn(`${error.message} Updating without Files. Check your R2 subscription and permissions, then run update again.`);
    return { manifest };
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
    delete manifest.files_declined;
    // Only a confirmed absence permits a subsequent retry to resume creation.
    manifest = {
      ...manifest,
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
      // Only a definitive rejection is safe to forget. A timeout could mean the
      // bucket exists already, so leave its creation record intact for recovery.
      if (!input.acceptedDuringUpdate || previouslyEnabled || !(error instanceof CliError)) throw error;
      const denied = /permission|forbidden|unauthorized|R2 is not enabled|enable R2|R2 subscription/i.test(error.details ?? "");
      if (!denied) throw error;
      manifest = input.manifest;
      writeManifest(dir, manifest);
      ui.warn("Cloudflare rejected bucket creation. Updating without Files. Check R2 access and run update again.");
      return { manifest };
    }
  }

  manifest = markStep(
    dir,
    {
      ...manifest,
      files: {
        acknowledged_at: manifest.files!.acknowledged_at,
        enabled: true,
        bucket_name: bucket,
        provisioned: true,
      },
    },
    "r2-bucket",
  );
  return { manifest, bucketName: bucket };
}
