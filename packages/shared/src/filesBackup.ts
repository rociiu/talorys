import { z } from "zod";
import { BACKUP_MAX_BYTES } from "./constants";
import {
  FILE_BACKUP_FORMAT,
  FILE_LIMITS,
  fileBackupFileSchema,
  fileBackupFolderSchema,
  fileBackupLinkSchema,
  fileBackupVersionSchema,
} from "./files";

// ---------- Bounded Multipart Files Backup Format (v2) ----------

export const FILE_BACKUP_MULTIPART_VERSION = 2;
export const FILE_BACKUP_PART_FORMAT = "talorys-files-manifest-part";

/** Default UTF-8 serialized byte cap per manifest metadata part (4 MiB — safely below BACKUP_MAX_BYTES). */
export const FILE_BACKUP_PART_MAX_BYTES = 4 * 1024 * 1024;
/** Minimum configurable part byte cap (allows deterministic small-part testing). */
export const FILE_BACKUP_PART_MIN_BYTES = 4 * 1024;
/** Hard upper bound per manifest part so every request stays safely below BACKUP_MAX_BYTES (25 MiB). */
export const FILE_BACKUP_PART_HARD_MAX_BYTES = 8 * 1024 * 1024;

/** Maximum lifetime an active export pin/session can be extended via renewals (24 hours). */
export const FILE_BACKUP_EXPORT_MAX_LIFETIME_MS = 24 * 60 * 60_000;
/** TTL for an uncommitted staged multipart import session (6 hours). */
export const FILE_BACKUP_IMPORT_SESSION_TTL_MS = 6 * 60 * 60_000;
/** Retention window for a committed multipart import session's pending list / replay summary (24 hours). */
export const FILE_BACKUP_IMPORT_RETENTION_MS = 24 * 60 * 60_000;

export const FILE_BACKUP_MANIFEST_FILENAME = "talorys-files-manifest.json";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_PART_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export const fileBackupPartCountsSchema = z.object({
  folders: z.number().int().min(0),
  files: z.number().int().min(0),
  versions: z.number().int().min(0),
  links: z.number().int().min(0),
});
export type FileBackupPartCounts = z.infer<typeof fileBackupPartCountsSchema>;

export const fileBackupTotalsSchema = z.object({
  folders: z.number().int().min(0),
  files: z.number().int().min(0),
  versions: z.number().int().min(0),
  ready_versions: z.number().int().min(0),
  missing_versions: z.number().int().min(0),
  unverified_versions: z.number().int().min(0),
  links: z.number().int().min(0),
  total_binary_bytes: z.number().int().min(0),
});
export type FileBackupTotals = z.infer<typeof fileBackupTotalsSchema>;

export const fileBackupPartRecordsSchema = z.object({
  folders: z.array(fileBackupFolderSchema).default([]),
  files: z.array(fileBackupFileSchema).default([]),
  versions: z.array(fileBackupVersionSchema).default([]),
  links: z.array(fileBackupLinkSchema).default([]),
});
export type FileBackupPartRecords = z.infer<typeof fileBackupPartRecordsSchema>;

export const fileBackupPartSchema = z.object({
  format: z.literal(FILE_BACKUP_PART_FORMAT),
  version: z.literal(FILE_BACKUP_MULTIPART_VERSION),
  snapshot_id: z.string().min(1).max(64),
  part_index: z.number().int().min(1),
  part_id: z.string().min(1).max(64),
  exported_at: z.string(),
  app_version: z.string().optional(),
  metadata_only: z.boolean().default(false),
  records: fileBackupPartRecordsSchema,
  counts: fileBackupPartCountsSchema,
  records_sha256: z.string().regex(SHA256_HEX_RE, { message: "Invalid records_sha256 digest" }),
});
export type FileBackupManifestPart = z.infer<typeof fileBackupPartSchema>;

export const fileBackupPartDescriptorSchema = z.object({
  part_index: z.number().int().min(1),
  part_id: z.string().min(1).max(64),
  filename: z.string().regex(SAFE_PART_FILENAME_RE, { message: "Invalid part filename" }),
  byte_length: z.number().int().min(1).max(BACKUP_MAX_BYTES),
  sha256: z.string().regex(SHA256_HEX_RE, { message: "Invalid part sha256 digest" }),
  records_sha256: z.string().regex(SHA256_HEX_RE, { message: "Invalid part records_sha256 digest" }),
  counts: fileBackupPartCountsSchema,
});
export type FileBackupPartDescriptor = z.infer<typeof fileBackupPartDescriptorSchema>;

export const fileBackupIndexSchema = z.object({
  format: z.literal(FILE_BACKUP_FORMAT),
  version: z.literal(FILE_BACKUP_MULTIPART_VERSION),
  multipart: z.literal(true),
  snapshot_id: z.string().min(1).max(64),
  pin_id: z.string().min(1).max(64).optional(),
  exported_at: z.string(),
  app_version: z.string().optional(),
  metadata_only: z.boolean().default(false),
  part_max_bytes: z.number().int().min(FILE_BACKUP_PART_MIN_BYTES).max(BACKUP_MAX_BYTES),
  total_parts: z.number().int().min(1),
  totals: fileBackupTotalsSchema,
  parts: z.array(fileBackupPartDescriptorSchema).min(1),
  manifest_sha256: z.string().regex(SHA256_HEX_RE, { message: "Invalid manifest_sha256 digest" }),
});
export type FileBackupManifestIndex = z.infer<typeof fileBackupIndexSchema>;

export const fileBackupExportSessionStartSchema = z
  .object({
    pin: z.boolean().optional().default(true),
    metadata_only: z.boolean().optional().default(false),
    part_max_bytes: z
      .number()
      .int()
      .min(FILE_BACKUP_PART_MIN_BYTES)
      .max(FILE_BACKUP_PART_HARD_MAX_BYTES)
      .optional()
      .default(FILE_BACKUP_PART_MAX_BYTES),
  })
  .strict();

export interface FileBackupExportSessionInfo {
  snapshot_id: string;
  pin_id?: string;
  exported_at: string;
  app_version: string;
  metadata_only: boolean;
  part_max_bytes: number;
  totals: FileBackupTotals;
  initial_cursor: string;
  expires_at: string;
}

export interface FileBackupImportSessionInfo {
  session_id: string;
  snapshot_id: string;
  status: "staging" | "committed" | "cancelled" | "expired" | "failed";
  resumed?: boolean;
  total_parts: number;
  uploaded_part_indices: number[];
  missing_part_indices: number[];
  expires_at: string;
}

export interface FileBackupImportPendingItem {
  version_id: string;
  unverified: boolean;
  source_missing: boolean;
}

export interface FileBackupImportPendingPage {
  items: FileBackupImportPendingItem[];
  next_cursor: string | null;
  has_more: boolean;
}

// ---------- Deterministic UTF-8 byte & integrity helpers (environment-agnostic) ----------

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function fileBackupPartId(partIndex: number): string {
  return `part-${String(partIndex).padStart(4, "0")}`;
}

export function fileBackupPartFilename(partIndex: number): string {
  return `talorys-files-manifest-part-${String(partIndex).padStart(4, "0")}.json`;
}

/** Deterministic canonical JSON representation of a part's records object for SHA-256 verification. */
export function canonicalPartRecordsJson(records: FileBackupPartRecords): string {
  return JSON.stringify({
    folders: records.folders,
    files: records.files,
    versions: records.versions,
    links: records.links,
  });
}

/** Deterministic string input for `manifest_sha256` across all parts in index order. */
export function manifestDigestInput(
  parts: readonly Pick<FileBackupPartDescriptor, "part_index" | "part_id" | "records_sha256" | "counts">[],
): string {
  return [...parts]
    .sort((a, b) => a.part_index - b.part_index)
    .map(
      (p) =>
        `${p.part_index}:${p.part_id}:${p.records_sha256.toLowerCase()}:${p.counts.folders}:${p.counts.files}:${p.counts.versions}:${p.counts.links}`,
    )
    .join("\n");
}

/**
 * Validates structural consistency of a v2 multipart index manifest (contiguous 1..N parts,
 * unique part IDs and filenames, byte bounds, and aggregate count consistency).
 * Returns an error message string if invalid, or `null` when structurally valid.
 */
export function validateFileBackupIndexStructure(index: FileBackupManifestIndex): string | null {
  if (index.parts.length !== index.total_parts) {
    return `Index declares total_parts=${index.total_parts} but lists ${index.parts.length} part(s).`;
  }
  const seenIndices = new Set<number>();
  const seenIds = new Set<string>();
  const seenFilenames = new Set<string>();
  let folders = 0;
  let files = 0;
  let versions = 0;
  let links = 0;

  for (const p of index.parts) {
    if (p.part_index < 1 || p.part_index > index.total_parts) {
      return `Part index ${p.part_index} is outside 1..${index.total_parts}.`;
    }
    if (seenIndices.has(p.part_index)) {
      return `Index contains duplicate part_index ${p.part_index}.`;
    }
    if (seenIds.has(p.part_id)) {
      return `Index contains duplicate part_id ${p.part_id}.`;
    }
    if (seenFilenames.has(p.filename)) {
      return `Index contains duplicate filename ${p.filename}.`;
    }
    if (p.byte_length > BACKUP_MAX_BYTES) {
      return `Part ${p.part_index} byte_length (${p.byte_length}) exceeds BACKUP_MAX_BYTES (${BACKUP_MAX_BYTES}).`;
    }
    seenIndices.add(p.part_index);
    seenIds.add(p.part_id);
    seenFilenames.add(p.filename);
    folders += p.counts.folders;
    files += p.counts.files;
    versions += p.counts.versions;
    links += p.counts.links;
  }

  for (let i = 1; i <= index.total_parts; i++) {
    if (!seenIndices.has(i)) {
      return `Index is missing descriptor for part ${i}.`;
    }
  }

  if (
    folders !== index.totals.folders
    || files !== index.totals.files
    || versions !== index.totals.versions
    || links !== index.totals.links
  ) {
    return "Index totals do not match the sum of part record counts.";
  }
  if (index.totals.files > FILE_LIMITS.maxFiles) {
    return `Backup declares ${index.totals.files} files, exceeding the maximum limit (${FILE_LIMITS.maxFiles}).`;
  }
  if (index.totals.versions > FILE_LIMITS.maxVersions) {
    return `Backup declares ${index.totals.versions} versions, exceeding the maximum limit (${FILE_LIMITS.maxVersions}).`;
  }
  if (index.totals.ready_versions + index.totals.missing_versions !== index.totals.versions) {
    return "Index ready_versions + missing_versions does not equal total versions.";
  }
  return null;
}

// ---------- Shared Backup & Restore Completion Model (CLI + Web UI) ----------

export const BACKUP_COMPLETION_STATUSES = ["complete", "partial", "failed"] as const;
export type BackupCompletionStatus = (typeof BACKUP_COMPLETION_STATUSES)[number];

export const BACKUP_EXIT_CODES = {
  COMPLETE: 0,
  FAILED: 1,
  PARTIAL: 2,
  CANCELLED: 130,
} as const;

export type BackupIssueCode =
  | "fatal_error"
  | "incomplete_metadata"
  | "known_missing_source"
  | "unexpected_missing_r2"
  | "missing_local_binary"
  | "integrity_mismatch"
  | "failed_transfer"
  | "version_conflict"
  | "skipped_links"
  | "unverified_binary"
  | "cancelled";

export interface FilesBackupCounters {
  metadataPartsExported: number;
  metadataPartsTotal: number;
  /** Ready binaries newly downloaded and verified in this run. */
  exported: number;
  /** Ready binaries already present on disk with matching exact size & SHA-256 and reused on resume. */
  reused: number;
  /** Versions already marked `missing` in the source manifest prior to export. */
  knownMissingSource: number;
  /** Versions listed as `ready` in the manifest whose R2 object unexpectedly returned 404 / FILES_CONTENT_MISSING. */
  unexpectedMissingR2: number;
  /** Binaries rejected due to SHA-256 or byte-size verification mismatch. */
  integrityMismatches: number;
  /** Binaries that failed transfer for other reasons (HTTP 5xx, network errors, write errors). */
  failedTransfers: number;
  /** Ready versions exported without an authoritative SHA-256 checksum to verify against. */
  unverified: number;
  /** Operation was cancelled/interrupted before processing all items. */
  cancelled: boolean;
  /** Hard failure preventing export completion (e.g. auth, snapshot invalidated, browser fallback limit). */
  fatalError?: boolean;
}

export interface FilesRestoreCounters {
  metadataPartsUploaded: number;
  metadataPartsTotal: number;
  foldersImported: number;
  filesImported: number;
  linksImported: number;
  /** Binaries newly uploaded and verified in this run. */
  restored: number;
  /** Identical ready versions already present on the server and legitimately reused. */
  reused: number;
  /** Versions already marked `missing` in the source backup manifest without a local binary. */
  knownMissingSource: number;
  /** Required backup binaries whose local `<versionId>.bin` file was missing. */
  missingLocal: number;
  /** Binary uploads rejected due to SHA-256 checksum or byte-size mismatch. */
  integrityMismatches: number;
  /** Binary uploads that failed for other reasons (HTTP 5xx, network errors, quota, etc.). */
  failedTransfers: number;
  /** Unresolved version conflicts (immutable collision, version number collision, purging). */
  conflicts: number;
  /** Entity links skipped due to missing target, version conflict, or version mismatch. */
  skippedLinks: number;
  /** Versions restored without an authoritative SHA-256 checksum in a legacy manifest. */
  unverified: number;
  /** Operation was cancelled/interrupted before processing all items. */
  cancelled: boolean;
  /** Hard failure preventing restore completion (e.g. manifest invalid, commit failed, auth failed). */
  fatalError?: boolean;
}

export interface BackupCompletionEvaluation {
  status: BackupCompletionStatus;
  issues: BackupIssueCode[];
}

/**
 * Authoritative completion classifier for Files backup (export), shared identically by CLI and Web UI.
 * - `complete`: all metadata parts and all required binaries succeeded/reused with zero missing,
 *   zero integrity mismatches, zero transfer failures, zero unverified binaries, and not cancelled.
 * - `failed`: fatal error, incomplete metadata parts, or zero binaries succeeded while transfer/integrity/unexpected-404/cancellation failed.
 * - `partial`: metadata succeeded and operation finished with incomplete binaries (known missing source,
 *   partial progress with some failures/missing/unverified/cancellation).
 */
export function evaluateBackupCompletion(c: FilesBackupCounters): BackupCompletionEvaluation {
  const issues: BackupIssueCode[] = [];
  if (c.fatalError) issues.push("fatal_error");
  if (c.metadataPartsTotal <= 0 || c.metadataPartsExported < c.metadataPartsTotal) {
    issues.push("incomplete_metadata");
  }
  if (c.knownMissingSource > 0) issues.push("known_missing_source");
  if (c.unexpectedMissingR2 > 0) issues.push("unexpected_missing_r2");
  if (c.integrityMismatches > 0) issues.push("integrity_mismatch");
  if (c.failedTransfers > 0) issues.push("failed_transfer");
  if (c.unverified > 0) issues.push("unverified_binary");
  if (c.cancelled) issues.push("cancelled");

  if (c.fatalError || c.metadataPartsTotal <= 0 || c.metadataPartsExported < c.metadataPartsTotal) {
    return { status: "failed", issues };
  }
  if (issues.length === 0) {
    return { status: "complete", issues };
  }

  const succeededBinaries = c.exported + c.reused;
  const hardBinaryErrors = c.failedTransfers + c.integrityMismatches + c.unexpectedMissingR2;
  if (succeededBinaries === 0 && (hardBinaryErrors > 0 || c.cancelled)) {
    return { status: "failed", issues };
  }
  return { status: "partial", issues };
}

/**
 * Authoritative completion classifier for Files restore (import), shared identically by CLI and Web UI.
 * - `complete`: all metadata parts uploaded & committed, every required binary restored or legitimately reused,
 *   with zero missing binaries, zero conflicts, zero skipped links, zero integrity mismatches,
 *   zero failed transfers, zero unverified binaries, and not cancelled.
 * - `failed`: fatal error, incomplete metadata parts, or zero binaries restored/reused when transfer failures
 *   or integrity mismatches occurred.
 * - `partial`: metadata committed, but unresolved missing binaries, conflicts, skipped links,
 *   unverified legacy binaries, cancellation, or mixed success + failure occurred.
 */
export function evaluateRestoreCompletion(c: FilesRestoreCounters): BackupCompletionEvaluation {
  const issues: BackupIssueCode[] = [];
  if (c.fatalError) issues.push("fatal_error");
  if (c.metadataPartsTotal <= 0 || c.metadataPartsUploaded < c.metadataPartsTotal) {
    issues.push("incomplete_metadata");
  }
  if (c.knownMissingSource > 0) issues.push("known_missing_source");
  if (c.missingLocal > 0) issues.push("missing_local_binary");
  if (c.integrityMismatches > 0) issues.push("integrity_mismatch");
  if (c.failedTransfers > 0) issues.push("failed_transfer");
  if (c.conflicts > 0) issues.push("version_conflict");
  if (c.skippedLinks > 0) issues.push("skipped_links");
  if (c.unverified > 0) issues.push("unverified_binary");
  if (c.cancelled) issues.push("cancelled");

  if (c.fatalError || c.metadataPartsTotal <= 0 || c.metadataPartsUploaded < c.metadataPartsTotal) {
    return { status: "failed", issues };
  }
  if (issues.length === 0) {
    return { status: "complete", issues };
  }

  const succeededBinaries = c.restored + c.reused;
  const hardBinaryErrors = c.failedTransfers + c.integrityMismatches;
  if (succeededBinaries === 0 && hardBinaryErrors > 0) {
    return { status: "failed", issues };
  }
  if (succeededBinaries === 0 && c.cancelled && c.filesImported === 0) {
    return { status: "failed", issues };
  }
  return { status: "partial", issues };
}

/** Maps a completion status to its documented CLI exit code (0=complete, 1=failed, 2=partial). */
export function exitCodeForCompletion(
  status: BackupCompletionStatus,
  opts: { allowPartial?: boolean } = {},
): number {
  if (status === "complete") return BACKUP_EXIT_CODES.COMPLETE;
  if (status === "partial") {
    return opts.allowPartial ? BACKUP_EXIT_CODES.COMPLETE : BACKUP_EXIT_CODES.PARTIAL;
  }
  return BACKUP_EXIT_CODES.FAILED;
}

/** Keep the snapshot pinned even during a single slow download. The server owns the hard deadline. */
export function startExportPinRenewal(request: (signal: AbortSignal) => Promise<number>, signal?: AbortSignal): () => void {
  const controller = new AbortController();
  const stopped = () => signal?.aborted || controller.signal.aborted;
  const interval = FILE_LIMITS.exportPinTtlMs / 2;
  let timer = setTimeout(renew, interval);

  async function renew() {
    if (stopped()) return;
    let delay = interval;
    try {
      const status = await request(AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      if ([401, 403, 404, 409, 410].includes(status)) return;
      if (status < 200 || status >= 300) delay = 60_000;
    } catch {
      // A transient failure should not interrupt an in-flight object download.
      delay = 60_000;
    }
    if (!stopped()) timer = setTimeout(renew, delay);
  }

  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
