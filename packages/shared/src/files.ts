import { z } from "zod";

/** Application limits for optional R2-backed Files. Exact bytes internally. */
export const FILE_LIMITS = {
  /** Conservative default within Cloudflare R2 Standard's 10 GB-month included allowance. */
  maxStorageBytes: 8_000_000_000,
  /** Hard ceiling for owner-configured storage cap (100 GB). */
  maxStorageBytesCeiling: 100_000_000_000,
  /** Single original file upload limit (50 MiB). */
  maxOriginalBytes: 50 * 1024 * 1024,
  /** Maximum input size accepted for document extraction (10 MiB). */
  maxExtractBytes: 10 * 1024 * 1024,
  /** Maximum canonical extracted UTF-8 Markdown size stored per version (512 KiB). */
  maxExtractedUtf8Bytes: 512 * 1024,
  /** Maximum indexed chunks per extracted version. */
  maxChunksPerVersion: 128,
  /** Target chunk size in characters (~350-450 estimated tokens) and overlap. */
  chunkTargetChars: 1600,
  chunkOverlapChars: 160,
  /** Conservative separate SQLite budget for aggregate indexed document text (64 MiB). */
  maxAggregateIndexBytes: 64 * 1024 * 1024,
  /** Maximum total files including trash. */
  maxFiles: 10_000,
  /** Maximum retained immutable versions across all files. */
  maxVersions: 20_000,
  /** Maximum simultaneous in-flight uploads per installation. */
  maxActiveUploads: 3,
  /** Maximum attempted/reserved upload bytes per UTC day (500 MiB). */
  maxUploadBytesPerDay: 500 * 1024 * 1024,
  /** Maximum explicit file attachments per new chat message. */
  maxChatAttachments: 5,
  /** Maximum active project files included in a project-scoped chat turn. */
  maxProjectScopedFiles: 10,
  /** Maximum folder nesting depth (root = 0). */
  maxFolderDepth: 16,
  /** Conservative browser fallback limit when File System Access API streaming is unavailable (256 MiB / 50 files). */
  browserFallbackExportMaxBytes: 256 * 1024 * 1024,
  browserFallbackExportMaxFiles: 50,
  /** Days trashed files are retained before scheduled expiration. */
  trashRetentionDays: 30,
  /** Default daily document extraction jobs cap. */
  maxProcessingJobsPerDay: 10,
  maxProcessingJobsPerDayCeiling: 100,
  /** Local estimates for R2 Class A and Class B operations per UTC day. */
  maxClassAOpsPerDay: 10_000,
  maxClassAOpsPerDayCeiling: 100_000,
  maxClassBOpsPerDay: 50_000,
  maxClassBOpsPerDayCeiling: 500_000,
  /** Reserved cleanup op headroom so garbage collection is never permanently stranded. */
  cleanupOpReserve: 250,
  /** List pagination defaults. */
  defaultPageLimit: 50,
  maxPageLimit: 100,
  /** Upload reservation expiry (30 minutes) and active attempt lease (5 minutes). */
  uploadTtlMs: 30 * 60_000,
  attemptLeaseMs: 5 * 60_000,
  /** Export pin TTL (2 hours). */
  exportPinTtlMs: 2 * 60 * 60_000,
  /** Document retrieval budget caps per chat turn. */
  maxRetrievalExcerpts: 5,
  maxRetrievalTokens: 1500,
  maxRetrievalRemainingShare: 0.25,
  /** Maximum source files referenced on a task plan or attached on atomic task creation. */
  maxEntityAttachmentsBatch: 20,
} as const;

export const FILE_BACKUP_FORMAT = "talorys-files-manifest";
export const FILE_BACKUP_VERSION = 1;

/** Stable internal link scheme inserted into notes for attached files (never a public URL). */
export const FILE_NOTE_LINK_SCHEME = "talorys-file://";

export const FILE_STATES = ["active", "trashed", "purging", "missing"] as const;
export type FileState = (typeof FILE_STATES)[number];

export const FILE_VERSION_STATES = ["ready", "missing", "purging"] as const;
export type FileVersionState = (typeof FILE_VERSION_STATES)[number];

export const FILE_UPLOAD_STATES = ["reserved", "receiving", "stored", "completed", "cancelled", "expired", "failed"] as const;
export type FileUploadState = (typeof FILE_UPLOAD_STATES)[number];

export const FILE_PROCESSING_STATUSES = [
  "not_processed",
  "queued",
  "processing",
  "retry_scheduled",
  "ready",
  "ready_partial",
  "failed",
  "unsupported",
  "unavailable",
  "cancelled",
] as const;
export type FileProcessingStatus = (typeof FILE_PROCESSING_STATUSES)[number];

export const FILE_JOB_KINDS = ["extract", "purge_file", "cleanup_upload", "reconcile", "expire_trash"] as const;
export type FileJobKind = (typeof FILE_JOB_KINDS)[number];

export const FILE_JOB_STATUSES = ["queued", "running", "retry_scheduled", "completed", "failed", "cancelled"] as const;
export type FileJobStatus = (typeof FILE_JOB_STATUSES)[number];

export const FILE_ENTITY_TYPES = ["task", "project", "note", "message"] as const;
export type FileEntityType = (typeof FILE_ENTITY_TYPES)[number];

export const FILE_CATEGORIES = ["all", "recent", "favorites", "documents", "images", "other", "trash"] as const;
export type FileCategory = (typeof FILE_CATEGORIES)[number];

export const FILE_SORT_FIELDS = ["updated_at", "created_at", "name", "size_bytes"] as const;
export type FileSortField = (typeof FILE_SORT_FIELDS)[number];

export const FILE_PREVIEW_KINDS = ["text", "markdown", "image", "none"] as const;
export type FilePreviewKind = (typeof FILE_PREVIEW_KINDS)[number];

// ---------- Settings ----------

export const fileSettingsSchema = z.object({
  /** Owner toggle for new file uploads and processing. Reading/exporting/purging existing files remains allowed while configured. */
  enabled: z.boolean(),
  /** Auto-extract eligible uploads. Defaults OFF: conversion requires explicit owner action. */
  autoExtract: z.boolean(),
  /** Local managed R2 storage cap in bytes. */
  maxStorageBytes: z.number().int().min(10 * 1024 * 1024).max(FILE_LIMITS.maxStorageBytesCeiling),
  /** Local daily Class A operation estimate cap. */
  maxClassAOpsPerDay: z.number().int().min(100).max(FILE_LIMITS.maxClassAOpsPerDayCeiling),
  /** Local daily Class B operation estimate cap. */
  maxClassBOpsPerDay: z.number().int().min(500).max(FILE_LIMITS.maxClassBOpsPerDayCeiling),
  /** Daily document extraction job cap. */
  maxProcessingJobsPerDay: z.number().int().min(0).max(FILE_LIMITS.maxProcessingJobsPerDayCeiling),
});
export type FileSettings = z.infer<typeof fileSettingsSchema>;

export const DEFAULT_FILE_SETTINGS: FileSettings = {
  enabled: true,
  autoExtract: false,
  maxStorageBytes: FILE_LIMITS.maxStorageBytes,
  maxClassAOpsPerDay: FILE_LIMITS.maxClassAOpsPerDay,
  maxClassBOpsPerDay: FILE_LIMITS.maxClassBOpsPerDay,
  maxProcessingJobsPerDay: FILE_LIMITS.maxProcessingJobsPerDay,
};

// ---------- Validation primitives ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Explicitly rejecting ASCII control characters in file and folder names.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const PATH_SEP_RE = /[/\\]/;

export const fileUuidSchema = z.string().regex(UUID_RE, { message: "Must be a valid UUID" });

function validDisplayName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (CONTROL_CHARS_RE.test(trimmed)) return false;
  if (PATH_SEP_RE.test(trimmed)) return false;
  return true;
}

export const fileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(validDisplayName, { message: "Invalid filename", params: { reason: "FILE_INVALID_NAME" } });

export const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(validDisplayName, { message: "Invalid folder name", params: { reason: "FILE_INVALID_NAME" } });

export const mimeTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i, { message: "Invalid MIME type" });

// ---------- Input schemas ----------

export const folderCreateSchema = z
  .object({
    name: folderNameSchema,
    parent_id: fileUuidSchema.nullable().optional().default(null),
  })
  .strict();

export const folderUpdateSchema = z
  .object({
    name: folderNameSchema.optional(),
    parent_id: fileUuidSchema.nullable().optional(),
    expected_revision: z.number().int().min(1),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.parent_id !== undefined, { message: "Provide a name or parent folder to update" });

export const folderDeleteSchema = z
  .object({
    expected_revision: z.number().int().min(1),
  })
  .strict();

export const fileUploadInitSchema = z
  .object({
    idempotency_key: z.string().trim().min(8).max(128),
    name: fileNameSchema,
    size_bytes: z.number().int().min(1).max(FILE_LIMITS.maxOriginalBytes),
    mime_type: mimeTypeSchema.optional().default("application/octet-stream"),
    folder_id: fileUuidSchema.nullable().optional().default(null),
    description: z.string().trim().max(2000).optional().default(""),
    /** When replacing an existing active file with a new immutable version. */
    replace_file_id: fileUuidSchema.optional(),
    expected_file_revision: z.number().int().min(1).optional(),
    request_extraction: z.boolean().optional().default(false),
    acknowledged_ai_processing: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.replace_file_id && v.expected_file_revision === undefined) {
      ctx.addIssue({ code: "custom", path: ["expected_file_revision"], message: "expected_file_revision is required when replacing a file" });
    }
    if (!v.replace_file_id && v.expected_file_revision !== undefined) {
      ctx.addIssue({ code: "custom", path: ["replace_file_id"], message: "replace_file_id is required when expected_file_revision is set" });
    }
  });

export const fileUpdateSchema = z
  .object({
    name: fileNameSchema.optional(),
    folder_id: fileUuidSchema.nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    favorite: z.boolean().optional(),
    expected_revision: z.number().int().min(1),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.folder_id !== undefined || v.description !== undefined || v.favorite !== undefined, {
    message: "Provide at least one field to update",
  });

export const fileTrashSchema = z
  .object({
    expected_revision: z.number().int().min(1),
  })
  .strict();

export const fileRestoreSchema = z
  .object({
    expected_revision: z.number().int().min(1),
    folder_id: fileUuidSchema.nullable().optional(),
  })
  .strict();

export const filePurgeSchema = z
  .object({
    expected_revision: z.number().int().min(1),
    confirm: z.literal("PURGE"),
    /** Optional safety check: fails with CONFLICT if live links changed since the confirmation dialog opened. */
    expected_link_count: z.number().int().min(0).optional(),
  })
  .strict();

export const fileListQuerySchema = z.object({
  folder_id: z.string().max(64).optional(),
  q: z.string().max(200).optional(),
  type: z.enum(["all", "documents", "images", "other"]).optional(),
  category: z.enum(FILE_CATEGORIES).optional().default("all"),
  favorite: z.enum(["true", "false"]).optional(),
  state: z.enum(["active", "trashed", "missing", "all"]).optional(),
  sort: z.enum(FILE_SORT_FIELDS).optional().default("updated_at"),
  order: z.enum(["asc", "desc"]).optional().default("desc"),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(FILE_LIMITS.maxPageLimit).optional().default(FILE_LIMITS.defaultPageLimit),
  include_content_matches: z.enum(["true", "false"]).optional(),
});

export const fileLinkCreateSchema = z
  .object({
    file_id: fileUuidSchema,
    version_id: fileUuidSchema.nullable().optional().default(null),
  })
  .strict();

export const fileProcessRequestSchema = z
  .object({
    version_id: fileUuidSchema.optional(),
    acknowledged_ai_processing: z.boolean().optional().default(false),
  })
  .strict();

export const fileLinksQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(FILE_LIMITS.maxPageLimit).optional().default(FILE_LIMITS.defaultPageLimit),
  offset: z.coerce.number().int().nonnegative().optional().default(0),
});

export const chatAttachmentInputSchema = z
  .object({
    file_id: fileUuidSchema,
    version_id: fileUuidSchema,
  })
  .strict();
export type ChatAttachmentInput = z.infer<typeof chatAttachmentInputSchema>;

export const chatAttachmentsListSchema = z
  .array(chatAttachmentInputSchema)
  .max(FILE_LIMITS.maxChatAttachments)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      const key = `${item.file_id}:${item.version_id}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: "Duplicate file attachment",
          params: { reason: "FILE_DUPLICATE_ATTACHMENT" },
        });
      }
      seen.add(key);
    });
  });

export const planSourceFileSchema = z.object({
  file_id: fileUuidSchema,
  version_id: fileUuidSchema.nullable().optional().default(null),
  name: z.string().trim().max(255).optional(),
});
export type PlanSourceFile = z.infer<typeof planSourceFileSchema>;

// ---------- Domain & API DTOs ----------

export interface Folder {
  id: string;
  parent_id: string | null;
  name: string;
  revision: number;
  created_at: string;
  updated_at: string;
  file_count?: number;
  subfolder_count?: number;
}

export interface FileVersion {
  id: string;
  file_id: string;
  version_number: number;
  size_bytes: number;
  declared_mime: string;
  detected_mime: string;
  etag: string | null;
  sha256: string | null;
  state: FileVersionState;
  created_at: string;
  is_current: boolean;
  pinned_link_count?: number;
  processing?: FileProcessingSummary | null;
}

export interface FileProcessingSummary {
  version_id: string;
  status: FileProcessingStatus;
  active_generation: number;
  pending_generation: number | null;
  converter: string | null;
  truncated: boolean;
  truncation_reason: string | null;
  diagnostic: string | null;
  indexed_bytes: number;
  chunk_count: number;
  processed_at: string | null;
  updated_at: string;
}

export interface FileRecord {
  id: string;
  folder_id: string | null;
  name: string;
  description: string;
  favorite: boolean;
  current_version_id: string | null;
  state: FileState;
  revision: number;
  created_at: string;
  updated_at: string;
  trashed_at: string | null;
  /** Resolved summary of current version. */
  size_bytes: number;
  mime_type: string;
  detected_mime: string;
  version_count: number;
  preview_kind: FilePreviewKind;
  extract_mode: "native_text" | "workers_ai" | "workers_ai_image" | "none";
  processing_status: FileProcessingStatus;
  processing_truncated: boolean;
  link_count: number;
  /** Non-null when returned from content search. */
  content_snippet?: string | null;
}

export interface FileDetail extends FileRecord {
  current_version: FileVersion | null;
  processing: FileProcessingSummary | null;
  folder_path: { id: string; name: string }[];
  link_summary: {
    total: number;
    tasks: number;
    projects: number;
    notes: number;
    messages: number;
  };
}

export interface FileListPage {
  files: FileRecord[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface FileUploadSession {
  id: string;
  state: FileUploadState;
  name: string;
  expected_size_bytes: number;
  declared_mime: string;
  folder_id: string | null;
  replace_file_id: string | null;
  expected_file_revision: number | null;
  observed_bytes: number | null;
  committed_file_id: string | null;
  committed_version_id: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface FileUploadCompleteResult {
  upload: FileUploadSession;
  file: FileDetail;
  version: FileVersion;
  extraction_job_id: string | null;
}

export interface EntityFileLink {
  link_id: string;
  entity_type: FileEntityType;
  entity_id: string;
  file_id: string | null;
  version_id: string | null;
  /** True when explicitly pinned to a version (always true for messages). */
  pinned: boolean;
  /** True when the underlying file or version was trashed, purged, or missing. */
  unavailable: boolean;
  unavailable_reason: "trashed" | "purged" | "missing" | null;
  file_name: string | null;
  size_bytes: number | null;
  mime_type: string | null;
  preview_kind: FilePreviewKind;
  processing_status: FileProcessingStatus | null;
  is_outdated: boolean;
  created_at: string;
}

export interface ReverseFileLink {
  link_id: string;
  entity_type: FileEntityType;
  entity_id: string;
  title: string;
  path: string;
  version_id: string | null;
  pinned: boolean;
  created_at: string;
}

export interface ReverseFileLinksPage {
  links: ReverseFileLink[];
  total: number;
  has_more: boolean;
}

export interface MessageFileAttachment {
  link_id: string;
  file_id: string | null;
  version_id: string | null;
  name: string | null;
  size_bytes: number | null;
  mime_type: string | null;
  unavailable: boolean;
  unavailable_reason: "trashed" | "purged" | "missing" | null;
  processing_status: FileProcessingStatus | null;
}

export interface DocumentCitation {
  citation_key: string;
  file_id: string | null;
  version_id: string | null;
  file_name: string | null;
  chunk_id: string | null;
  heading: string | null;
  page_locator: string | null;
  /** Non-page chunk/section locator when no verified page number exists. */
  chunk_locator?: string | null;
  unavailable: boolean;
}

export interface FileJob {
  id: string;
  kind: FileJobKind;
  target_id: string;
  version_id: string | null;
  generation: number;
  status: FileJobStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface FilePreviewResult {
  file_id: string;
  version_id: string;
  name: string;
  mime_type: string;
  preview_kind: FilePreviewKind;
  available: boolean;
  truncated?: boolean;
  text?: string;
  unavailable_reason?: "unsupported" | "too_large" | "missing" | "storage_unavailable" | "trashed";
}

export interface FileCapability {
  /** True when the Worker has the optional `FILES` R2 bucket binding configured. */
  configured: boolean;
  /** True when owner settings permit new file uploads/processing. */
  enabled: boolean;
  /** True when storage is configured and reachable (not degraded). */
  available: boolean;
  /** True when configured, but recent storage operations failed or objects are missing. */
  degraded: boolean;
  /** True when Workers AI conversion is available (`env.AI` bound and not mock-only). */
  ai_conversion_available: boolean;
  /** True when SQLite document index still has headroom. */
  indexing_available: boolean;
  last_storage_ok_at: string | null;
  limits: {
    max_storage_bytes: number;
    max_original_bytes: number;
    max_extract_bytes: number;
    max_extracted_utf8_bytes: number;
    max_chunks_per_version: number;
    max_aggregate_index_bytes: number;
    max_files: number;
    max_versions: number;
    max_active_uploads: number;
    max_upload_bytes_per_day: number;
    max_chat_attachments: number;
    max_folder_depth: number;
    trash_retention_days: number;
    max_processing_jobs_per_day: number;
    max_class_a_ops_per_day: number;
    max_class_b_ops_per_day: number;
  };
}

export interface FileUsageReport {
  day: string;
  configured: boolean;
  enabled: boolean;
  degraded: boolean;
  storage: {
    committed_bytes: number;
    reserved_bytes: number;
    cleanup_bytes: number;
    derivative_bytes: number;
    total_managed_bytes: number;
    limit_bytes: number;
    file_count: number;
    max_files: number;
    version_count: number;
    max_versions: number;
    reserved_files?: number;
    reserved_versions?: number;
    active_uploads: number;
    max_active_uploads: number;
  };
  index: {
    indexed_bytes: number;
    limit_bytes: number;
    indexing_available: boolean;
  };
  today: {
    upload_bytes: number;
    upload_bytes_limit: number;
    class_a_ops: number;
    class_a_ops_limit: number;
    class_b_ops: number;
    class_b_ops_limit: number;
    processing_jobs: number;
    processing_jobs_limit: number;
  };
  health: {
    last_storage_ok_at: string | null;
    last_reconcile_at: string | null;
    pending_jobs: number;
    failed_jobs: number;
    pending_cleanup_objects: number;
    missing_versions: number;
    orphan_objects: number;
  };
  warnings: string[];
  dashboard_url: string;
  note: string;
}

// ---------- Backup manifest ----------

export const fileBackupFolderSchema = z.object({
  id: fileUuidSchema,
  parent_id: fileUuidSchema.nullable(),
  name: folderNameSchema,
  created_at: z.string(),
  updated_at: z.string(),
});
export type FileBackupFolder = z.infer<typeof fileBackupFolderSchema>;

export const fileBackupFileSchema = z.object({
  id: fileUuidSchema,
  folder_id: fileUuidSchema.nullable(),
  name: fileNameSchema,
  description: z.string().max(2000).default(""),
  favorite: z.boolean().default(false),
  current_version_id: fileUuidSchema.nullable(),
  state: z.enum(["active", "trashed", "missing"]),
  created_at: z.string(),
  updated_at: z.string(),
  trashed_at: z.string().nullable().default(null),
});
export type FileBackupFile = z.infer<typeof fileBackupFileSchema>;

export const fileBackupVersionSchema = z.object({
  id: fileUuidSchema,
  file_id: fileUuidSchema,
  version_number: z.number().int().min(1),
  size_bytes: z.number().int().min(1).max(FILE_LIMITS.maxOriginalBytes),
  declared_mime: z.string().max(150),
  detected_mime: z.string().max(150),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).nullable(),
  state: z.enum(["ready", "missing"]),
  created_at: z.string(),
});
export type FileBackupVersion = z.infer<typeof fileBackupVersionSchema>;

export const fileBackupLinkSchema = z.object({
  id: fileUuidSchema,
  entity_type: z.enum(FILE_ENTITY_TYPES),
  entity_id: z.string().min(1).max(64),
  file_id: fileUuidSchema,
  version_id: fileUuidSchema.nullable(),
  created_at: z.string(),
});
export type FileBackupLink = z.infer<typeof fileBackupLinkSchema>;

export const fileBackupManifestSchema = z.object({
  format: z.literal(FILE_BACKUP_FORMAT),
  version: z.literal(FILE_BACKUP_VERSION),
  snapshot_id: z.string().min(1).max(64),
  pin_id: z.string().min(1).max(64).optional(),
  exported_at: z.string(),
  app_version: z.string().optional(),
  /** True for metadata-only JSON backups; false when paired with binary objects. */
  metadata_only: z.boolean().default(false),
  folders: z.array(fileBackupFolderSchema).default([]),
  files: z.array(fileBackupFileSchema).default([]),
  versions: z.array(fileBackupVersionSchema).default([]),
  links: z.array(fileBackupLinkSchema).default([]),
  missing_versions: z.array(fileUuidSchema).default([]),
  /** Versions lacking a SHA-256 checksum (e.g. legacy manifests); never reported as cryptographically verified. */
  unverified_versions: z.array(fileUuidSchema).default([]),
});
export type FileBackupManifest = z.infer<typeof fileBackupManifestSchema>;
