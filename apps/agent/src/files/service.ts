import {
  FILE_LIMITS,
  type FileCapability,
  type FileDetail,
  type FileJob,
  type FileListPage,
  type FilePreviewResult,
  type FileUsageReport,
  type FileVersion,
  type Folder,
} from "@talorys/shared";
import { type Database, now } from "../db/database";
import { AppError, NotFoundError } from "../api/errors";
import { FolderRepository } from "../db/repositories/folders";
import { FileRepository, type ListFilesInput, presentDocument, presentVersion } from "../db/repositories/files";
import { FileLinkRepository } from "../db/repositories/file-links";
import { FileJobRepository } from "../db/repositories/file-jobs";
import type { SettingsService } from "../services/settings";
import type { ActivityLog } from "../services/usage";
import { FileQuotaService } from "./quota";
import { R2FileStorage, type FileStorage } from "./storage";
import { FileUploadService } from "./uploads";
import { DocumentProcessor, type DocumentConverter } from "./processing";
import { FileRetrievalService } from "./retrieval";
import { FileJobsService, type FileJobScheduler } from "./jobs";
import { FileBackupService } from "./backup";
import {
  classifyFileFormat,
  fileDownloadHeaders,
  parseSingleByteRange,
  safeDownloadMime,
} from "./security";

export interface FileServiceDeps {
  db: Database;
  settings: SettingsService;
  activity: ActivityLog;
  installationId: string;
  r2Bucket?: R2Bucket;
  storageOverride?: FileStorage;
  getConverter: () => DocumentConverter | null;
  scheduler: FileJobScheduler;
}

const MAX_SAFE_TEXT_PREVIEW_BYTES = 512 * 1024;

/**
 * Domain orchestrator for Talorys Files & Connected Workspace.
 * Coordinates storage, quota, uploads, folders, versions, typed links, extraction,
 * retrieval, durable background jobs, and complete backups.
 */
export class FileService {
  readonly folders: FolderRepository;
  readonly files: FileRepository;
  readonly links: FileLinkRepository;
  readonly jobRepo: FileJobRepository;
  readonly quota: FileQuotaService;
  readonly uploads: FileUploadService;
  readonly processor: DocumentProcessor;
  readonly retrieval: FileRetrievalService;
  readonly jobs: FileJobsService;
  readonly backup: FileBackupService;

  private storage: FileStorage | null;
  private converterOverride: DocumentConverter | null | undefined = undefined;

  constructor(private readonly deps: FileServiceDeps) {
    this.storage = deps.storageOverride ?? (deps.r2Bucket ? new R2FileStorage(deps.r2Bucket, deps.installationId) : null);
    this.folders = new FolderRepository(deps.db);
    this.files = new FileRepository(deps.db);
    this.links = new FileLinkRepository(deps.db);
    this.jobRepo = new FileJobRepository(deps.db);
    this.quota = new FileQuotaService(deps.db, deps.settings, this.jobRepo);

    this.processor = new DocumentProcessor({
      db: deps.db,
      files: this.files,
      jobs: this.jobRepo,
      quota: this.quota,
      activity: deps.activity,
      getStorage: () => this.storage,
      getConverter: () => (this.converterOverride !== undefined ? this.converterOverride : deps.getConverter()),
      isEnabled: () => this.quota.fileSettings().enabled,
      onJobQueued: () => this.jobs.wakeSoon(),
    });

    this.uploads = new FileUploadService({
      db: deps.db,
      files: this.files,
      jobs: this.jobRepo,
      quota: this.quota,
      activity: deps.activity,
      getStorage: () => this.storage,
      isEnabled: () => this.quota.fileSettings().enabled,
      onCleanupScheduled: () => this.jobs.wakeSoon(),
      onRequestExtraction: (fileId, versionId, acknowledgedAi) => {
        const res = this.processor.requestExtraction(fileId, {
          versionId,
          acknowledgedAiProcessing: acknowledgedAi,
        });
        return res.job.id;
      },
      getFileDetail: (fileId) => this.getDetail(fileId),
    });

    this.retrieval = new FileRetrievalService(deps.db);

    this.jobs = new FileJobsService({
      db: deps.db,
      settings: deps.settings,
      files: this.files,
      links: this.links,
      jobs: this.jobRepo,
      quota: this.quota,
      processor: this.processor,
      uploads: this.uploads,
      activity: deps.activity,
      getStorage: () => this.storage,
      scheduler: deps.scheduler,
    });

    this.backup = new FileBackupService({
      db: deps.db,
      files: this.files,
      jobs: this.jobRepo,
      quota: this.quota,
      activity: deps.activity,
      getStorage: () => this.storage,
    });
  }

  /** Allows tests to attach/detach a deterministic storage adapter at runtime without recreating the DO. */
  setStorageForTest(storage: FileStorage | null): void {
    this.storage = storage;
  }

  /** Allows tests to inject or clear a deterministic document converter without mutating global env.AI. */
  setConverterForTest(converter: DocumentConverter | null | undefined): void {
    this.converterOverride = converter;
  }

  getStorage(): FileStorage | null {
    return this.storage;
  }

  isConfigured(): boolean {
    return this.storage !== null;
  }

  capability(): FileCapability {
    const configured = this.isConfigured();
    const cfg = this.quota.fileSettings();
    const ledger = this.quota.ledger();
    const degraded = configured && ledger.degraded === 1;
    return {
      configured,
      enabled: cfg.enabled,
      available: configured && !degraded,
      degraded,
      ai_conversion_available: (this.converterOverride !== undefined ? this.converterOverride : this.deps.getConverter()) !== null,
      indexing_available: this.quota.indexingAvailable(),
      last_storage_ok_at: ledger.last_storage_ok_at,
      limits: {
        max_storage_bytes: cfg.maxStorageBytes,
        max_original_bytes: FILE_LIMITS.maxOriginalBytes,
        max_extract_bytes: FILE_LIMITS.maxExtractBytes,
        max_extracted_utf8_bytes: FILE_LIMITS.maxExtractedUtf8Bytes,
        max_chunks_per_version: FILE_LIMITS.maxChunksPerVersion,
        max_aggregate_index_bytes: FILE_LIMITS.maxAggregateIndexBytes,
        max_files: FILE_LIMITS.maxFiles,
        max_versions: FILE_LIMITS.maxVersions,
        max_active_uploads: FILE_LIMITS.maxActiveUploads,
        max_upload_bytes_per_day: FILE_LIMITS.maxUploadBytesPerDay,
        max_chat_attachments: FILE_LIMITS.maxChatAttachments,
        max_folder_depth: FILE_LIMITS.maxFolderDepth,
        trash_retention_days: FILE_LIMITS.trashRetentionDays,
        max_processing_jobs_per_day: cfg.maxProcessingJobsPerDay,
        max_class_a_ops_per_day: cfg.maxClassAOpsPerDay,
        max_class_b_ops_per_day: cfg.maxClassBOpsPerDay,
      },
    };
  }

  usage(): FileUsageReport {
    return this.quota.report(this.isConfigured());
  }

  /** Owner-only bounded health check: verifies bucket readability without calling AI. */
  async checkStorageHealth(): Promise<{ ok: boolean; configured: boolean; latency_ms: number | null; error?: string }> {
    if (!this.storage) {
      return { ok: false, configured: false, latency_ms: null, error: "FILES R2 bucket binding is not configured." };
    }
    const started = Date.now();
    try {
      this.quota.recordOp("class_a", 1, { isCleanup: true });
      await this.storage.list({ limit: 1 });
      this.quota.recordStorageOk();
      return { ok: true, configured: true, latency_ms: Date.now() - started };
    } catch (error) {
      this.quota.recordStorageDegraded();
      return {
        ok: false,
        configured: true,
        latency_ms: Date.now() - started,
        error: error instanceof Error ? error.message.slice(0, 160) : "Storage check failed",
      };
    }
  }

  // ---------- Folders ----------

  listFolders(parentId?: string | null): Folder[] {
    return this.folders.list(parentId);
  }

  createFolder(input: { name: string; parent_id?: string | null }): Folder {
    return this.folders.create(input);
  }

  updateFolder(id: string, patch: { name?: string; parent_id?: string | null; expected_revision: number }): Folder {
    return this.folders.update(id, patch);
  }

  deleteFolder(id: string, expectedRevision: number): void {
    this.folders.deleteEmpty(id, expectedRevision);
  }

  // ---------- Files ----------

  list(input: ListFilesInput = {}): FileListPage {
    return this.files.list(input);
  }

  getDetail(id: string): FileDetail {
    const base = this.files.getHydrated(id);
    if (!base) throw new NotFoundError("File not found.");
    const currentVerRow = base.current_version_id ? this.files.getVersionRow(base.current_version_id) : null;
    const docRow = currentVerRow ? this.files.getDocument(currentVerRow.id) : null;
    const processing = docRow ? presentDocument(docRow) : null;
    const pinnedCounts = currentVerRow ? this.files.batchPinnedCountsByVersion([currentVerRow.id]) : new Map<string, number>();
    return {
      ...base,
      current_version: currentVerRow
        ? presentVersion(currentVerRow, base.current_version_id, processing, pinnedCounts.get(currentVerRow.id) ?? 0)
        : null,
      processing,
      folder_path: this.folders.ancestors(base.folder_id),
      link_summary: this.links.linkSummary(id),
    };
  }

  listVersions(fileId: string, limit = 50): FileVersion[] {
    const file = this.files.requireRow(fileId);
    const rows = this.files.listVersionRows(fileId, limit);
    const pinned = this.files.batchPinnedCountsByVersion(rows.map((r) => r.id));
    return rows.map((row) => {
      const doc = this.files.getDocument(row.id);
      return presentVersion(row, file.current_version_id, doc ? presentDocument(doc) : null, pinned.get(row.id) ?? 0);
    });
  }

  update(
    id: string,
    patch: { name?: string; folder_id?: string | null; description?: string; favorite?: boolean; expected_revision: number },
  ): FileDetail {
    this.files.updateMetadata(id, patch);
    return this.getDetail(id);
  }

  trash(id: string, expectedRevision: number): FileDetail {
    const row = this.files.trash(id, expectedRevision);
    // Cancel any queued extraction jobs for this file's versions so trashed content won't finish indexing later.
    for (const v of this.files.listVersionRows(id, 500)) {
      this.jobRepo.cancelActiveForTarget("extract", v.id);
    }
    this.deps.activity.record("file.trashed", `Moved file ${row.id} to Trash`);
    return this.getDetail(id);
  }

  restore(id: string, expectedRevision: number, folderId?: string | null): FileDetail {
    const row = this.files.restore(id, expectedRevision, folderId);
    this.deps.activity.record("file.restored", `Restored file ${row.id} from Trash`);
    return this.getDetail(id);
  }

  /**
   * Permanently purges a file after explicit owner confirmation & impact revalidation.
   * Synchronously marks the file unavailable, invalidates pending extraction jobs, unlinks/anonymizes
   * relationships, and enqueues durable physical R2 cleanup.
   */
  async purge(
    id: string,
    opts: { expected_revision: number; expected_link_count?: number; runImmediately?: boolean },
  ): Promise<{ job: FileJob; completed: boolean }> {
    const job = this.deps.db.transaction(() => {
      const existing = this.files.requireRow(id);
      if (existing.revision !== opts.expected_revision) {
        throw new AppError("CONFLICT", "This file changed elsewhere.", { file: this.getDetail(id) }, undefined, "FILES_REVISION_CONFLICT");
      }
      if (this.jobRepo.hasActiveExportPinForFile(id)) {
        throw new AppError(
          "CONFLICT",
          "This file is pinned by an active backup export. Cancel or finish the export before purging.",
          undefined,
          undefined,
          "FILES_EXPORT_PINNED",
        );
      }
      const impact = this.links.linkSummary(id);
      if (opts.expected_link_count !== undefined && impact.total !== opts.expected_link_count) {
        throw new AppError(
          "CONFLICT",
          "References to this file changed while the confirmation dialog was open. Review the updated impact before purging.",
          { link_summary: impact },
          undefined,
          "FILES_PURGE_IMPACT_CHANGED",
        );
      }

      const versions = this.files.listVersionRows(id, 500);
      const derivBytes =
        this.deps.db.one<{ b: number | null }>(
          `SELECT sum(d.size_bytes) AS b FROM tal_file_derivatives d JOIN tal_file_versions v ON v.id = d.version_id WHERE v.file_id = ? AND d.state IN ('staging','active')`,
          id,
        )?.b ?? 0;
      const origBytes = versions.reduce((sum, v) => sum + v.size_bytes, 0);

      for (const v of versions) {
        this.jobRepo.cancelActiveForTarget("extract", v.id);
        this.deps.db.run(
          `UPDATE tal_file_documents SET pending_generation = NULL, status = 'cancelled', updated_at = ? WHERE version_id = ?`,
          now(),
          v.id,
        );
        this.jobRepo.enqueueCleanup(v.object_key, "purge_file", v.size_bytes);
      }
      const derivs = this.deps.db.all<{ object_key: string; size_bytes: number }>(
        `SELECT d.object_key, d.size_bytes FROM tal_file_derivatives d JOIN tal_file_versions v ON v.id = d.version_id WHERE v.file_id = ?`,
        id,
      );
      for (const d of derivs) {
        this.jobRepo.enqueueCleanup(d.object_key, "purge_file_derivative", d.size_bytes);
      }

      // Synchronously remove/anonymize references and hide file before physical cleanup completes.
      this.links.unlinkForPurge(id);
      this.deps.db.run(`UPDATE tal_files SET state = 'purging', updated_at = ? WHERE id = ?`, now(), id);
      this.deps.db.run(`UPDATE tal_file_versions SET state = 'purging' WHERE file_id = ?`, id);
      this.quota.moveCommittedToCleanup(origBytes, {
        filesRemoved: 1,
        versionsRemoved: versions.length,
        derivativeBytes: derivBytes,
      });

      return this.jobRepo.enqueue({
        kind: "purge_file",
        target_id: id,
        generation: 1,
        max_attempts: 6,
      });
    });

    if (opts.runImmediately && this.storage) {
      await this.jobs.processBatch({ maxJobs: 2, maxDeletes: 10 });
      const updated = this.jobRepo.get(job.id) ?? job;
      return { job: updated, completed: updated.status === "completed" };
    }
    this.jobs.wakeSoon();
    return { job, completed: false };
  }

  // ---------- Downloads & Safe Previews ----------

  /**
   * Authenticated binary download / HEAD with single byte-range support (200 / 206 / 416).
   * Streams directly from R2; never exposes object keys or bucket URLs.
   */
  async streamContent(
    fileId: string,
    opts: { versionId?: string; method?: "GET" | "HEAD"; rangeHeader?: string | null; inline?: boolean } = {},
  ): Promise<Response> {
    if (!this.storage) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured for this deployment.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    const file = this.files.requireRow(fileId);
    if (file.state === "purging") {
      throw new NotFoundError("This file has been permanently deleted.");
    }
    if (file.state === "trashed" && !opts.versionId) {
      throw new AppError("CONFLICT", "Restore this file from Trash before downloading it.", undefined, undefined, "FILES_SOURCE_UNAVAILABLE");
    }
    const targetVersionId = opts.versionId ?? file.current_version_id;
    if (!targetVersionId) {
      throw new AppError("NOT_FOUND", "No stored version is available for this file.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    const version = this.files.getVersionForFile(file.id, targetVersionId);
    if (!version || version.state === "purging") {
      throw new NotFoundError("File version not found.");
    }
    if (version.state === "missing") {
      throw new AppError("NOT_FOUND", "The stored binary for this version is missing.", undefined, undefined, "FILES_CONTENT_MISSING");
    }

    const totalSize = version.size_bytes;
    const range = parseSingleByteRange(opts.rangeHeader, totalSize);
    const method = opts.method ?? "GET";

    this.quota.recordOp("class_b", 1);

    if (method === "HEAD") {
      let head: Awaited<ReturnType<FileStorage["head"]>>;
      try {
        head = await this.storage.head(version.object_key);
      } catch {
        this.quota.recordStorageDegraded();
        throw new AppError("SERVICE_UNAVAILABLE", "Storage is temporarily unreachable.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
      }
      if (!head) {
        this.markVersionMissing(file.id, version.id);
        throw new AppError("NOT_FOUND", "The file binary is missing from storage.", undefined, undefined, "FILES_CONTENT_MISSING");
      }
      this.quota.recordStorageOk();
      const headers = fileDownloadHeaders({
        filename: file.name,
        mimeType: version.detected_mime,
        contentLength: range ? range.length : head.size,
        etag: head.etag ?? version.etag,
        range,
        totalSize: head.size,
        sha256: version.sha256,
        inline: opts.inline,
      });
      return new Response(null, { status: range ? 206 : 200, headers });
    }

    let obj: Awaited<ReturnType<FileStorage["get"]>>;
    try {
      obj = await this.storage.get(version.object_key, range ? { range: { offset: range.start, length: range.length } } : undefined);
    } catch {
      this.quota.recordStorageDegraded();
      throw new AppError("SERVICE_UNAVAILABLE", "Storage is temporarily unreachable.", undefined, undefined, "FILES_STORAGE_UNAVAILABLE");
    }
    if (!obj) {
      this.markVersionMissing(file.id, version.id);
      throw new AppError("NOT_FOUND", "The file binary is missing from storage.", undefined, undefined, "FILES_CONTENT_MISSING");
    }
    this.quota.recordStorageOk();

    const headers = fileDownloadHeaders({
      filename: file.name,
      mimeType: version.detected_mime,
      contentLength: range ? range.length : obj.size,
      etag: obj.etag ?? version.etag,
      range,
      totalSize: obj.size,
      sha256: version.sha256,
      inline: opts.inline,
    });
    return new Response(obj.body, { status: range ? 206 : 200, headers });
  }

  /**
   * Returns a safe preview descriptor or bounded UTF-8 text/Markdown content for allowlisted formats.
   * HTML, SVG, scripts, executables, and unsupported types NEVER return inline markup.
   */
  async preview(fileId: string, versionId?: string): Promise<FilePreviewResult> {
    const file = this.files.requireRow(fileId);
    const targetVersionId = versionId ?? file.current_version_id;
    if (!targetVersionId) {
      throw new NotFoundError("File version not found.");
    }
    const version = this.files.getVersionForFile(file.id, targetVersionId);
    if (!version) throw new NotFoundError("File version not found.");

    const policy = classifyFileFormat(version.detected_mime, version.declared_mime);
    const base: FilePreviewResult = {
      file_id: file.id,
      version_id: version.id,
      name: file.name,
      mime_type: safeDownloadMime(version.detected_mime),
      preview_kind: policy.previewKind,
      available: false,
    };

    if (file.state === "trashed" && !versionId) {
      return { ...base, unavailable_reason: "trashed" };
    }
    if (version.state !== "ready") {
      return { ...base, unavailable_reason: "missing" };
    }
    if (!this.storage) {
      return { ...base, unavailable_reason: "storage_unavailable" };
    }

    // For extracted Office/PDF documents, optionally serve the canonical extracted Markdown derivative as safe text preview!
    if (policy.previewKind === "none") {
      const doc = this.files.getDocument(version.id);
      if (doc && (doc.status === "ready" || doc.status === "ready_partial") && doc.active_generation > 0) {
        const deriv = this.deps.db.one<{ object_key: string }>(
          `SELECT object_key FROM tal_file_derivatives WHERE version_id = ? AND generation = ? AND state = 'active' LIMIT 1`,
          version.id,
          doc.active_generation,
        );
        if (deriv) {
          try {
            this.quota.recordOp("class_b", 1);
            const obj = await this.storage.get(deriv.object_key);
            if (obj) {
              const text = await readStreamTextLimited(obj.body, MAX_SAFE_TEXT_PREVIEW_BYTES);
              return {
                ...base,
                preview_kind: "markdown",
                available: true,
                truncated: doc.truncated === 1 || text.truncated,
                text: text.text,
              };
            }
          } catch {
            /* fall through to unsupported download-only */
          }
        }
      }
      return { ...base, unavailable_reason: "unsupported" };
    }

    if (policy.previewKind === "image") {
      return { ...base, available: true };
    }

    // Text / Markdown preview: bounded streaming decode up to 512 KiB.
    this.quota.recordOp("class_b", 1);
    let obj: Awaited<ReturnType<FileStorage["get"]>>;
    try {
      obj = await this.storage.get(version.object_key, {
        range: { offset: 0, length: Math.min(version.size_bytes, MAX_SAFE_TEXT_PREVIEW_BYTES + 1) },
      });
    } catch {
      this.quota.recordStorageDegraded();
      return { ...base, unavailable_reason: "storage_unavailable" };
    }
    if (!obj) {
      this.markVersionMissing(file.id, version.id);
      return { ...base, unavailable_reason: "missing" };
    }
    this.quota.recordStorageOk();
    const decoded = await readStreamTextLimited(obj.body, MAX_SAFE_TEXT_PREVIEW_BYTES);
    return {
      ...base,
      available: true,
      truncated: decoded.truncated || version.size_bytes > MAX_SAFE_TEXT_PREVIEW_BYTES,
      text: decoded.text,
    };
  }

  private markVersionMissing(fileId: string, versionId: string): void {
    this.deps.db.transaction(() => {
      this.deps.db.run(`UPDATE tal_file_versions SET state = 'missing' WHERE id = ?`, versionId);
      this.deps.db.run(
        `UPDATE tal_files SET state = 'missing', updated_at = ? WHERE id = ? AND current_version_id = ? AND state = 'active'`,
        now(),
        fileId,
        versionId,
      );
      this.quota.recomputeLedger(true);
    });
  }
}

async function readStreamTextLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const rem = maxBytes - total;
    if (value.byteLength > rem) {
      if (rem > 0) chunks.push(value.subarray(0, rem));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  let end = merged.byteLength;
  if (truncated) {
    while (end > 0 && (merged[end - 1]! & 0xc0) === 0x80) end--;
    if (end > 0 && (merged[end - 1]! & 0x80) !== 0) end--;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged.subarray(0, end)).replaceAll("\0", ""),
    truncated,
  };
}
