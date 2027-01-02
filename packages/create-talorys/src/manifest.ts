import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors";

export const MANIFEST_FILE = "talorys.json";

/**
 * Local installation manifest. Identifies the deployment across retries and
 * upgrades. Contains no secrets.
 */
export interface Manifest {
  manifest_version: 1;
  installation_id: string;
  account_id: string;
  account_name?: string;
  worker_name: string;
  /** Immutable Cloudflare identity. Older installations pin it on their next update. */
  worker_id?: string;
  /** Correlates a create response lost before worker_id could be persisted. */
  worker_creation_tag?: string;
  pages_project_name: string;
  pages_project_id?: string;
  /** Random correlation marker, persisted before POST and cleared when pinned. */
  pages_creation_tag?: string;
  public_url: string | null;
  deployment_version: string | null;
  agent_name: string;
  timezone: string;
  /** Installer answer to "Enable semantic recall?". Missing in older manifests, read as false. */
  semantic?: boolean;
  /** Remember an explicit choice to keep Files off during installs and upgrades. */
  files_declined?: boolean;
  /** Optional R2 Files capability state. Absent on default installs without Files. */
  files?: {
    enabled: boolean;
    bucket_name: string;
    provisioned: boolean;
    /** Set only after the bucket was confirmed absent, immediately before creation. */
    creation_started?: boolean;
    acknowledged_at?: string;
  };
  status: "provisioning" | "deployed" | "failed";
  /** Completed steps, used to report progress when resuming. */
  steps: string[];
  created_at: string;
  updated_at: string;
}

export function manifestPath(dir: string): string {
  return join(dir, MANIFEST_FILE);
}

export function readManifest(dir: string): Manifest | null {
  const path = manifestPath(dir);
  if (!existsSync(path)) return null;
  let data: Manifest;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  } catch {
    throw new CliError(`${path} is not valid JSON.`, "Restore it from a backup, or move it away to start a fresh installation.");
  }
  for (const key of ["installation_id", "account_id", "worker_name", "pages_project_name"] as const) {
    if (typeof data[key] !== "string" || !data[key]) {
      throw new CliError(`${path} is missing "${key}".`, "Restore the file, or move it away to start a fresh installation.");
    }
  }
  if (
    (data.worker_id !== undefined && (typeof data.worker_id !== "string" || !data.worker_id.trim())) ||
    (data.worker_creation_tag !== undefined && (typeof data.worker_creation_tag !== "string" || !data.worker_creation_tag.trim())) ||
    (data.worker_id !== undefined && data.worker_creation_tag !== undefined)
  ) {
    throw new CliError("Invalid Worker identity in talorys.json.");
  }
  if (
    (data.pages_project_id !== undefined && (typeof data.pages_project_id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(data.pages_project_id) || !data.public_url)) ||
    (data.pages_creation_tag !== undefined && (typeof data.pages_creation_tag !== "string" || !/^[a-f0-9-]{36}$/.test(data.pages_creation_tag) || data.public_url || data.pages_project_id))
  ) throw new CliError("Invalid Pages identity in talorys.json.", "Restore this installation's original manifest.");
  // Older manifests omit Files. Reject inconsistent state before an update can
  // drop a binding or treat an unrelated bucket as an interrupted creation.
  const files = data.files;
  if (
    (data.files_declined !== undefined && typeof data.files_declined !== "boolean") ||
    (files !== undefined && (
      files?.enabled !== true || data.files_declined === true ||
      typeof files.bucket_name !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(files.bucket_name) ||
      typeof files.provisioned !== "boolean" ||
      (files.creation_started !== undefined && typeof files.creation_started !== "boolean") ||
      files.provisioned === Boolean(files.creation_started) ||
      (files.acknowledged_at !== undefined &&
        (typeof files.acknowledged_at !== "string" || !Number.isFinite(Date.parse(files.acknowledged_at))))
    ))
  ) {
    throw new CliError(`${path} has invalid Files settings.`, "Restore talorys.json from this installation before retrying.");
  }
  return {
    ...data,
    agent_name: typeof data.agent_name === "string" && data.agent_name.trim() ? data.agent_name : "Talorys",
    timezone: typeof data.timezone === "string" && data.timezone.trim() ? data.timezone : "UTC",
    public_url: typeof data.public_url === "string" ? data.public_url : null,
    deployment_version: typeof data.deployment_version === "string" ? data.deployment_version : null,
    steps: Array.isArray(data.steps) ? data.steps : [],
  };
}

/** Atomic write (temp file + rename) so an interrupted run never leaves a corrupt manifest. */
export function writeManifest(dir: string, manifest: Manifest): void {
  const path = manifestPath(dir);
  const tmp = `${path}.tmp`;
  const data: Manifest = { ...manifest, updated_at: new Date().toISOString() };
  // Defensive: the manifest must never contain secrets.
  const serialized = JSON.stringify(data, null, 2);
  if (/pbkdf2-sha256\$|SESSION_SECRET|OWNER_PASSWORD/i.test(serialized)) {
    throw new Error("Refusing to write secrets into the manifest");
  }
  writeFileSync(tmp, `${serialized}\n`, { mode: 0o644 });
  renameSync(tmp, path);
}

export function markStep(dir: string, manifest: Manifest, step: string): Manifest {
  const next = { ...manifest, steps: manifest.steps.includes(step) ? manifest.steps : [...manifest.steps, step] };
  writeManifest(dir, next);
  return next;
}
