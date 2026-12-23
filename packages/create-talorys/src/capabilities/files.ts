import { R2_DASHBOARD_URL } from "@talorys/shared/constants";
import { filesBucketName } from "../config";
import { CliError } from "../errors";
import { type Manifest, markStep, writeManifest } from "../manifest";
import type { Ui } from "../ui";
import type { Wrangler } from "../wrangler";

export const R2_BILLING_DISCLOSURE = [
  "Files requires a private Cloudflare R2 Standard bucket and an active R2 subscription.",
  `• To activate R2, choose the deployment account and complete checkout at ${R2_DASHBOARD_URL}`,
  "• Cloudflare R2 includes monthly free allowances (10 GB-month storage, 1M Class A ops, 10M Class B ops), shared account-wide across all buckets.",
  "• Account-wide usage exceeding Cloudflare's included allowances may incur charges. Talorys' local quota cannot guarantee a zero Cloudflare bill.",
  "• Your bucket stays private (no public URL or CDN). Updating never deletes your bucket or files.",
].join("\n");

export interface FilesProvisioningInput {
  dir: string;
  manifest: Manifest;
  wrangler: Wrangler;
  ui: Ui;
}

export async function reconcileFilesCapability(input: FilesProvisioningInput): Promise<{ manifest: Manifest; bucketName: string }> {
  const { dir, wrangler, ui } = input;
  let { manifest } = input;
  delete manifest.files_declined;
  if (manifest.files?.provisioned) {
    manifest.files.enabled = true;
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

  const bucket = manifest.files?.bucket_name || filesBucketName(manifest.installation_id);
  const creationStarted = manifest.files?.bucket_name === bucket && manifest.files.creation_started;

  const existsBefore = await ui.step(
    `Checking R2 bucket (${bucket})`,
    () => wrangler.r2BucketExists(bucket),
    (ok) => (ok ? `R2 bucket ${bucket} exists` : `R2 bucket ${bucket} does not exist yet`),
  );

  if (existsBefore) {
    if (!creationStarted) {
      throw new CliError(
        `An R2 bucket named "${bucket}" already exists in this Cloudflare account, but was not created by this installation.`,
        "Refusing to adopt an existing bucket automatically to avoid mixing unrelated data.",
      );
    }
    ui.success(`Resuming with previously recorded R2 bucket ${bucket}`);
  } else {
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
      // A definitive rejection gives us no claim to a future bucket of this name.
      // Keep the creation record on timeouts so an interrupted request can resume.
      if (error instanceof CliError && /permission|forbidden|unauthorized|R2 is not enabled|enable R2|R2 subscription/i.test(error.details ?? "")) {
        writeManifest(dir, input.manifest);
      }
      throw error;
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
