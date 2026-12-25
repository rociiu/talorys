import {
  FILE_LIMITS,
  type FileJob,
  type FileProcessingSummary,
} from "@talorys/shared";
import { type Database, newId } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { type FileRepository, presentDocument } from "../db/repositories/files";
import type { FileJobRepository, JobRow } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage } from "./storage";
import { classifyFileFormat, derivedObjectKey } from "./security";

export interface MarkdownConversionInput {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface MarkdownConversionResult {
  markdown: string;
  converter: string;
  truncated?: boolean;
  truncationReason?: string;
}

/** Optional cloud converter interface backed by `env.AI.toMarkdown()`. */
export type DocumentConverter = (input: MarkdownConversionInput) => Promise<MarkdownConversionResult>;

function isTransientProviderMessage(message: string): boolean {
  return /\b(408|429|500|502|503|504|3040)\b|rate[\s-]?limit|timeout|timed out|capacity|overloaded|temporarily unavailable|try again|network|econnreset|socket/i.test(
    message,
  );
}

function isUnsupportedProviderMessage(message: string): boolean {
  return /unsupported|not supported|invalid format|mime|corrupt|password[\s-]?protected|encrypted|cannot parse|malformed/i.test(
    message,
  );
}

/** Creates the production Cloudflare Workers AI `toMarkdown()` adapter when `env.AI` supports it. */
export function createWorkersAiConverter(ai: Ai | undefined): DocumentConverter | null {
  if (!ai || typeof (ai as unknown as { toMarkdown?: unknown }).toMarkdown !== "function") return null;
  return async ({ name, mimeType, bytes }) => {
    const blob = new Blob([bytes], { type: mimeType });
    const raw = await (ai as unknown as {
      toMarkdown: (files: { name: string; blob: Blob }[]) => Promise<unknown>;
    }).toMarkdown([{ name, blob }]);

    const item = Array.isArray(raw) ? raw[0] : raw;
    if (!item || typeof item !== "object") {
      throw new AppError("SERVICE_UNAVAILABLE", "Document conversion returned an unexpected response.");
    }
    const rec = item as { format?: string; data?: unknown; error?: unknown };
    if (rec.format === "error" || rec.error) {
      const msg = typeof rec.error === "string" && rec.error.trim()
        ? rec.error.trim().slice(0, 200)
        : "Conversion provider rejected this document.";
      if (isTransientProviderMessage(msg)) {
        throw new AppError("SERVICE_UNAVAILABLE", msg);
      }
      throw new AppError("UNSUPPORTED_MEDIA_TYPE", msg, undefined, undefined, "FILES_UNSUPPORTED_FORMAT");
    }
    if (typeof rec.data !== "string") {
      throw new AppError("SERVICE_UNAVAILABLE", "Document conversion returned empty or invalid text.");
    }
    return {
      markdown: rec.data,
      converter: "workers-ai:toMarkdown",
    };
  };
}

export interface ChunkInput {
  ordinal: number;
  heading: string | null;
  page_locator: string | null;
  text: string;
  byte_length: number;
}

const encoder = new TextEncoder();

/** Truncates UTF-8 text cleanly at a byte boundary without splitting multibyte code points. */
export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean; byteLength: number } {
  const fullBytes = encoder.encode(text);
  if (fullBytes.byteLength <= maxBytes) {
    return { text, truncated: false, byteLength: fullBytes.byteLength };
  }
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we never split a character.
  while (end > 0 && (fullBytes[end]! & 0xc0) === 0x80) end--;
  const sliced = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(fullBytes.subarray(0, end));
  return { text: sliced, truncated: true, byteLength: end };
}

/**
 * Splits extracted Markdown/plain text into bounded chunks (~300-500 estimated tokens)
 * with modest overlap, preserving Markdown headings and explicit verified page markers only
 * (never inventing page numbers).
 */
export function chunkDocumentText(
  text: string,
  opts: {
    maxChunks?: number;
    targetChars?: number;
    overlapChars?: number;
  } = {},
): { chunks: ChunkInput[]; truncatedByChunkCap: boolean } {
  const maxChunks = opts.maxChunks ?? FILE_LIMITS.maxChunksPerVersion;
  const targetChars = opts.targetChars ?? FILE_LIMITS.chunkTargetChars;
  const overlapChars = opts.overlapChars ?? FILE_LIMITS.chunkOverlapChars;

  const cleaned = text.replace(/\r\n/g, "\n").replaceAll("\0", "").trim();
  if (!cleaned) return { chunks: [], truncatedByChunkCap: false };

  const lines = cleaned.split("\n");
  interface Segment {
    heading: string | null;
    page: string | null;
    text: string;
  }
  const segments: Segment[] = [];
  let currentHeading: string | null = null;
  let currentPage: string | null = null;
  let buffer: string[] = [];

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined) segments.push({ heading: currentHeading, page: currentPage, text: joined });
    buffer = [];
  };

  for (const rawLine of lines) {
    // Explicit verified page break markers: form feed or explicit <!-- page: N --> comment.
    const pageComment = /^\s*<!--\s*page\s*:\s*([0-9a-zA-Z_-]{1,16})\s*-->\s*$/i.exec(rawLine);
    if (pageComment) {
      flush();
      currentPage = `p. ${pageComment[1]}`;
      continue;
    }
    if (rawLine.includes("\f")) {
      const parts = rawLine.split("\f");
      if (parts[0]?.trim()) buffer.push(parts[0]);
      flush();
      const prevNum: number = currentPage ? Number(currentPage.replace(/\D+/g, "")) : 1;
      currentPage = `p. ${(Number.isFinite(prevNum) && prevNum > 0 ? prevNum : 1) + 1}`;
      const rest = parts.slice(1).join("\n").trim();
      if (rest) buffer.push(rest);
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(rawLine);
    if (headingMatch) {
      flush();
      currentHeading = headingMatch[2]!.slice(0, 120);
      buffer.push(rawLine);
      continue;
    }
    buffer.push(rawLine);
  }
  flush();

  const chunks: ChunkInput[] = [];
  let truncatedByChunkCap = false;

  const pushChunk = (heading: string | null, page: string | null, body: string): boolean => {
    const trimmed = body.trim();
    if (!trimmed) return true;
    if (chunks.length >= maxChunks) {
      truncatedByChunkCap = true;
      return false;
    }
    chunks.push({
      ordinal: chunks.length,
      heading,
      page_locator: page,
      text: trimmed,
      byte_length: encoder.encode(trimmed).byteLength,
    });
    return true;
  };

  for (const seg of segments) {
    if (chunks.length >= maxChunks) {
      truncatedByChunkCap = true;
      break;
    }
    if (seg.text.length <= targetChars) {
      if (!pushChunk(seg.heading, seg.page, seg.text)) break;
      continue;
    }
    let start = 0;
    while (start < seg.text.length) {
      if (chunks.length >= maxChunks) {
        truncatedByChunkCap = true;
        break;
      }
      let end = Math.min(start + targetChars, seg.text.length);
      if (end < seg.text.length) {
        const para = seg.text.lastIndexOf("\n\n", end);
        const nl = seg.text.lastIndexOf("\n", end);
        const sp = seg.text.lastIndexOf(" ", end);
        const minBreak = start + Math.floor(targetChars * 0.6);
        if (para >= minBreak) end = para;
        else if (nl >= minBreak) end = nl;
        else if (sp >= minBreak) end = sp;
      }
      const slice = seg.text.slice(start, end);
      if (!pushChunk(seg.heading, seg.page, slice)) break;
      if (end >= seg.text.length) break;
      const nextStart = Math.max(start + 1, end - overlapChars);
      start = nextStart;
    }
  }

  return { chunks, truncatedByChunkCap };
}

export interface DocumentProcessorDeps {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
  getConverter: () => DocumentConverter | null;
  isEnabled: () => boolean;
  /** Checks whether the daily AI request budget allows a cloud conversion call. */
  canUseCloudAi?: () => boolean;
  /** Charges one actual cloud AI conversion attempt against the daily AI request budget; returns false if exhausted. */
  chargeCloudAiAttempt?: () => boolean;
  onJobQueued?: () => void;
  nowMs?: () => number;
}

export type ExtractExecutionOutcome =
  | { status: "completed" }
  | { status: "cancelled" }
  | { status: "stale" }
  | { status: "settled"; jobStatus: "retry_scheduled" | "failed" | "cancelled" };

function classifyConversionError(error: unknown): {
  retryable: boolean;
  code: string;
  message: string;
  docStatus: "failed" | "unsupported" | "unavailable";
} {
  if (error instanceof AppError) {
    if (error.reason === "FILES_UNSUPPORTED_FORMAT" || error.code === "UNSUPPORTED_MEDIA_TYPE") {
      return { retryable: false, code: "UNSUPPORTED", message: error.message.slice(0, 200), docStatus: "unsupported" };
    }
    if (error.reason === "FILES_QUOTA_EXCEEDED") {
      return { retryable: false, code: "QUOTA_EXCEEDED", message: error.message.slice(0, 200), docStatus: "failed" };
    }
    if (error.code === "AI_UNAVAILABLE") {
      return { retryable: false, code: "AI_UNAVAILABLE", message: error.message.slice(0, 200), docStatus: "unavailable" };
    }
    if (error.code === "AI_LIMIT_REACHED" || error.reason === "FILES_PROCESSING_LIMIT") {
      return { retryable: false, code: "BUDGET_EXCEEDED", message: error.message.slice(0, 200), docStatus: "failed" };
    }
    if (error.code === "SERVICE_UNAVAILABLE" || error.code === "RATE_LIMITED") {
      return { retryable: true, code: "CONVERSION_TRANSIENT", message: error.message.slice(0, 200), docStatus: "failed" };
    }
    if (error.status >= 400 && error.status < 500) {
      return { retryable: false, code: error.code, message: error.message.slice(0, 200), docStatus: "failed" };
    }
  }
  const msg = error instanceof Error ? error.message.slice(0, 200) : "Extraction error";
  if (isTransientProviderMessage(msg)) {
    return { retryable: true, code: "CONVERSION_TRANSIENT", message: msg, docStatus: "failed" };
  }
  if (isUnsupportedProviderMessage(msg)) {
    return { retryable: false, code: "UNSUPPORTED", message: msg, docStatus: "unsupported" };
  }
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : null;
  if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return { retryable: false, code: "CONVERSION_REJECTED", message: msg, docStatus: "failed" };
  }
  return { retryable: true, code: "CONVERSION_ERROR", message: msg, docStatus: "failed" };
}

/**
 * Bounded on-demand document extraction & generation+attempt-fenced SQLite FTS5 indexing.
 * Extraction is completely independent of binary storage: failure never invalidates the original.
 */
export class DocumentProcessor {
  private readonly nowMs: () => number;

  constructor(private readonly deps: DocumentProcessorDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  getStatus(versionId: string): FileProcessingSummary | null {
    const row = this.deps.files.getDocument(versionId);
    return row ? presentDocument(row) : null;
  }

  /**
   * Validates format, input cap, AI consent/availability, processing & index budgets,
   * then atomically allocates a monotonic `pending_generation` and enqueues a durable `extract` job.
   */
  requestExtraction(
    fileId: string,
    opts: { versionId?: string; acknowledgedAiProcessing?: boolean } = {},
  ): { job: FileJob; processing: FileProcessingSummary } {
    if (!this.deps.getStorage()) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (!this.deps.isEnabled()) {
      throw new AppError("FORBIDDEN", "File processing is disabled in Settings.", undefined, undefined, "FILES_DISABLED");
    }

    const result = this.deps.db.transaction(() => {
      const file = this.deps.files.requireRow(fileId);
      if (file.state !== "active" || !file.current_version_id) {
        throw new AppError("CONFLICT", "Only active files can be processed.", undefined, undefined, "FILES_SOURCE_UNAVAILABLE");
      }
      const targetVersionId = opts.versionId ?? file.current_version_id;
      const version = this.deps.files.getVersionForFile(file.id, targetVersionId);
      if (!version) throw new NotFoundError("File version not found.");
      if (version.state !== "ready") {
        throw new AppError("CONFLICT", "File version content is missing or unavailable.", undefined, undefined, "FILES_CONTENT_MISSING");
      }

      const policy = classifyFileFormat(version.detected_mime, version.declared_mime);
      if (policy.extractMode === "none") {
        throw new AppError(
          "UNSUPPORTED_MEDIA_TYPE",
          "This file format is stored safely for download, but text extraction is not supported.",
          { mime: version.detected_mime },
          undefined,
          "FILES_UNSUPPORTED_FORMAT",
        );
      }
      if (version.size_bytes > FILE_LIMITS.maxExtractBytes) {
        throw new AppError(
          "PAYLOAD_TOO_LARGE",
          `Files larger than ${Math.round(FILE_LIMITS.maxExtractBytes / (1024 * 1024))} MiB cannot be extracted.`,
          { max_bytes: FILE_LIMITS.maxExtractBytes, size_bytes: version.size_bytes },
          undefined,
          "FILES_FILE_TOO_LARGE",
        );
      }

      const needsCloudConversion = policy.extractMode === "workers_ai" || policy.extractMode === "workers_ai_image";
      if (needsCloudConversion) {
        if (!this.deps.getConverter()) {
          throw new AppError(
            "AI_UNAVAILABLE",
            "Cloudflare Workers AI document conversion is not available in this deployment.",
            undefined,
            undefined,
            "FILES_UNSUPPORTED_FORMAT",
          );
        }
        if (!opts.acknowledgedAiProcessing) {
          throw new ValidationError(
            "Confirm that document contents may be processed by Cloudflare Workers AI before extracting.",
          );
        }
        if (this.deps.canUseCloudAi && !this.deps.canUseCloudAi()) {
          throw new AppError("AI_LIMIT_REACHED", "Daily AI request limit reached. Adjust it in Settings → AI.");
        }
      }

      if (!this.deps.quota.indexingAvailable(Math.min(version.size_bytes, FILE_LIMITS.maxExtractedUtf8Bytes))) {
        throw new AppError(
          "CONFLICT",
          "Document search index storage limit reached. Originals remain downloadable.",
          undefined,
          undefined,
          "FILES_INDEX_FULL",
        );
      }

      const existingDoc = this.deps.files.getDocument(version.id);
      if (
        existingDoc
        && (existingDoc.status === "queued" || existingDoc.status === "processing" || existingDoc.status === "retry_scheduled")
        && existingDoc.pending_generation
      ) {
        const existingJob = this.deps.jobs.enqueue({
          kind: "extract",
          target_id: version.id,
          version_id: version.id,
          generation: existingDoc.pending_generation,
          max_attempts: 3,
          payload: { file_id: file.id, version_id: version.id },
        });
        return { job: existingJob, processing: presentDocument(existingDoc) };
      }

      // Guard daily processing budget (counting already queued/running extract jobs so queuing cannot bypass the daily cap).
      const cfg = this.deps.quota.fileSettings();
      const ops = this.deps.quota.daily();
      const activeExtractJobs =
        this.deps.db.one<{ n: number }>(
          `SELECT count(*) AS n FROM tal_file_jobs WHERE kind = 'extract' AND status IN ('queued','running','retry_scheduled')`,
        )?.n ?? 0;
      if (ops.processing_jobs + activeExtractJobs >= cfg.maxProcessingJobsPerDay) {
        throw new AppError(
          "RATE_LIMITED",
          `Daily document processing limit (${cfg.maxProcessingJobsPerDay}) reached.`,
          { limit: cfg.maxProcessingJobsPerDay },
          undefined,
          "FILES_PROCESSING_LIMIT",
        );
      }

      // Monotonic generation allocation: never reuse a generation across retries, cancellations, or failures.
      const nextGen =
        Math.max(
          existingDoc?.active_generation ?? 0,
          existingDoc?.pending_generation ?? 0,
          existingDoc?.last_generation ?? 0,
        ) + 1;
      const ts = this.nowIso();
      this.deps.db.run(
        `INSERT INTO tal_file_documents (
          version_id, active_generation, pending_generation, last_generation, active_attempt_token, status, diagnostic, updated_at
         ) VALUES (?, 0, ?, ?, NULL, 'queued', NULL, ?)
         ON CONFLICT(version_id) DO UPDATE SET
           pending_generation = excluded.pending_generation,
           last_generation = excluded.last_generation,
           active_attempt_token = NULL,
           status = 'queued',
           diagnostic = NULL,
           updated_at = excluded.updated_at`,
        version.id,
        nextGen,
        nextGen,
        ts,
      );

      const job = this.deps.jobs.enqueue({
        kind: "extract",
        target_id: version.id,
        version_id: version.id,
        generation: nextGen,
        max_attempts: 3,
        payload: { file_id: file.id, version_id: version.id },
      });

      return { job, processing: presentDocument(this.deps.files.getDocument(version.id)!) };
    });

    this.deps.onJobQueued?.();
    return result;
  }

  /**
   * Manually retries a terminally failed `extract` job with a fresh monotonic generation,
   * enforcing Files-enabled state and active file/version eligibility.
   */
  retryExtractionJob(jobId: string): FileJob | null {
    if (!this.deps.getStorage()) {
      throw new AppError("NOT_CONFIGURED", "Files storage is not configured.", undefined, undefined, "FILES_NOT_CONFIGURED");
    }
    if (!this.deps.isEnabled()) {
      throw new AppError("FORBIDDEN", "File processing is disabled in Settings.", undefined, undefined, "FILES_DISABLED");
    }
    const job = this.deps.db.transaction(() => {
      const row = this.deps.jobs.getRow(jobId);
      if (row?.status !== "failed" || row.kind !== "extract") return null;
      const versionId = row.version_id ?? row.target_id;
      const version = this.deps.files.getVersionRow(versionId);
      if (version?.state !== "ready") {
        throw new AppError("CONFLICT", "File version content is missing or unavailable.", undefined, undefined, "FILES_CONTENT_MISSING");
      }
      const file = this.deps.files.getRow(version.file_id);
      if (file?.state !== "active") {
        throw new AppError("CONFLICT", "Only active files can be processed.", undefined, undefined, "FILES_SOURCE_UNAVAILABLE");
      }
      this.deps.quota.checkProcessingBudget();
      const doc = this.deps.files.getDocument(version.id);
      const nextGen =
        Math.max(doc?.active_generation ?? 0, doc?.pending_generation ?? 0, doc?.last_generation ?? 0, row.generation) + 1;
      const ts = this.nowIso();
      this.deps.db.run(
        `INSERT INTO tal_file_documents (
          version_id, active_generation, pending_generation, last_generation, active_attempt_token, status, diagnostic, updated_at
         ) VALUES (?, 0, ?, ?, NULL, 'queued', NULL, ?)
         ON CONFLICT(version_id) DO UPDATE SET
           pending_generation = excluded.pending_generation,
           last_generation = excluded.last_generation,
           active_attempt_token = NULL,
           status = 'queued',
           diagnostic = NULL,
           updated_at = excluded.updated_at`,
        version.id,
        nextGen,
        nextGen,
        ts,
      );
      return this.deps.jobs.retryFailed(jobId, { nextGeneration: nextGen });
    });
    if (job) this.deps.onJobQueued?.();
    return job;
  }

  /**
   * Cancels pending extractions for a file (used when trashing or purging) and clears
   * `pending_generation` / `active_attempt_token` while preserving any previously published status on trash.
   */
  cancelForFile(fileId: string, opts: { preserveActiveStatus?: boolean; diagnostic?: string | null } = {}): number {
    const ts = this.nowIso();
    const cancelled = this.deps.jobs.cancelExtractionsForFile(fileId);
    if (opts.preserveActiveStatus) {
      this.deps.db.run(
        `UPDATE tal_file_documents
         SET status = CASE
               WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
               ELSE 'cancelled'
             END,
             pending_generation = NULL,
             active_attempt_token = NULL,
             diagnostic = COALESCE(?, diagnostic),
             updated_at = ?
         WHERE version_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)
           AND (pending_generation IS NOT NULL OR status IN ('queued','processing','retry_scheduled'))`,
        opts.diagnostic ?? null,
        ts,
        fileId,
      );
    } else {
      this.deps.db.run(
        `UPDATE tal_file_documents
         SET status = 'cancelled',
             pending_generation = NULL,
             active_attempt_token = NULL,
             updated_at = ?
         WHERE version_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)`,
        ts,
        fileId,
      );
    }
    return cancelled;
  }

  /**
   * Recovers abandoned staging artifacts (unpublished chunks and staging R2 derivatives)
   * whose attempt token no longer corresponds to a live running `extract` job.
   */
  recoverAbandonedStaging(): { discardedChunks: number; queuedDerivatives: number } {
    return this.deps.db.transaction(() => {
      const discardedChunks = this.deps.db.run(
        `DELETE FROM tal_file_chunks
         WHERE published = 0
           AND NOT EXISTS (
             SELECT 1 FROM tal_file_jobs j
             WHERE j.kind = 'extract'
               AND j.status = 'running'
               AND (j.version_id = tal_file_chunks.version_id OR j.target_id = tal_file_chunks.version_id)
               AND j.generation = tal_file_chunks.generation
               AND j.lease_owner = tal_file_chunks.attempt_token
           )`,
      ).changes;

      const abandonedDerivs = this.deps.db.all<{ id: string }>(
        `SELECT d.id FROM tal_file_derivatives d
         WHERE d.state = 'staging'
           AND NOT EXISTS (
             SELECT 1 FROM tal_file_jobs j
             WHERE j.kind = 'extract'
               AND j.status = 'running'
               AND (j.version_id = d.version_id OR j.target_id = d.version_id)
               AND j.generation = d.generation
               AND j.lease_owner = d.attempt_token
           )`,
      );

      let queuedDerivatives = 0;
      for (const d of abandonedDerivs) {
        if (this.deps.quota.moveDerivativeToCleanup(d.id, "abandoned_staging_derivative")) {
          queuedDerivatives++;
        }
      }
      return { discardedChunks, queuedDerivatives };
    });
  }

  private stillAuthorized(fileId: string, versionId: string, generation: number, jobId: string, leaseOwner: string):
    | { ok: true; holdsLease: true; reason: "ok" }
    | { ok: false; holdsLease: boolean; reason: "lease_lost" | "disabled" | "invalidated" } {
    const holdsLease = this.deps.jobs.holdsLease(jobId, leaseOwner);
    if (!holdsLease) return { ok: false, holdsLease: false, reason: "lease_lost" };
    if (!this.deps.isEnabled()) return { ok: false, holdsLease: true, reason: "disabled" };
    const file = this.deps.files.getRow(fileId);
    const version = this.deps.files.getVersionRow(versionId);
    const doc = this.deps.files.getDocument(versionId);
    if (
      file?.state !== "active"
      || version?.state !== "ready"
      || !doc
      || doc.pending_generation !== generation
      || doc.active_attempt_token !== leaseOwner
    ) {
      return { ok: false, holdsLease: true, reason: "invalidated" };
    }
    return { ok: true, holdsLease: true, reason: "ok" };
  }

  /**
   * Atomically settles a job failure AND updates `tal_file_documents` so both tables always agree:
   * - On retryable failure with remaining attempts: preserves `pending_generation`, clears `active_attempt_token`,
   *   and transitions document status to `'retry_scheduled'`.
   * - On terminal failure (non-retryable or retry budget exhausted): clears `pending_generation` and sets terminal status.
   * - If the lease was already lost to another worker: makes ZERO mutations and returns `{ status: "stale" }`.
   */
  private settleFailure(
    jobId: string,
    versionId: string,
    generation: number,
    leaseOwner: string,
    opts: {
      code: string;
      message: string;
      retryable: boolean;
      terminalDocStatus?: "failed" | "unsupported" | "unavailable";
      cleanupAttempt?: { derivId?: string | null; deleteStagedChunks?: boolean };
    },
  ): ExtractExecutionOutcome {
    return this.deps.db.transaction(() => {
      const ts = this.nowIso();
      if (opts.cleanupAttempt?.deleteStagedChunks) {
        this.deps.db.run(
          `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ? AND attempt_token = ? AND published = 0`,
          versionId,
          generation,
          leaseOwner,
        );
      }
      if (opts.cleanupAttempt?.derivId) {
        this.deps.quota.moveDerivativeToCleanup(opts.cleanupAttempt.derivId, "failed_derivative");
      }

      if (!this.deps.jobs.holdsLease(jobId, leaseOwner)) {
        return { status: "stale" as const };
      }

      const failRes = this.deps.jobs.fail(jobId, leaseOwner, {
        code: opts.code,
        message: opts.message,
        retryable: opts.retryable,
      });
      if (!failRes.updated) {
        return { status: "stale" as const };
      }

      if (failRes.retryScheduled) {
        this.deps.db.run(
          `UPDATE tal_file_documents
           SET status = 'retry_scheduled',
               active_attempt_token = NULL,
               diagnostic = ?,
               updated_at = ?
           WHERE version_id = ? AND pending_generation = ?`,
          opts.message.slice(0, 240),
          ts,
          versionId,
          generation,
        );
        return { status: "settled" as const, jobStatus: "retry_scheduled" as const };
      }

      const terminalStatus = opts.terminalDocStatus ?? "failed";
      this.deps.db.run(
        `UPDATE tal_file_documents
         SET status = CASE
               WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
               ELSE ?
             END,
             pending_generation = NULL,
             active_attempt_token = NULL,
             diagnostic = ?,
             updated_at = ?
         WHERE version_id = ? AND pending_generation = ?`,
        terminalStatus,
        opts.message.slice(0, 240),
        ts,
        versionId,
        generation,
      );
      return { status: "settled" as const, jobStatus: "failed" as const };
    });
  }

  private settleFenceAbort(
    jobId: string,
    versionId: string,
    generation: number,
    leaseOwner: string,
    reason: "lease_lost" | "disabled" | "invalidated",
    opts: { derivId?: string | null; deleteStagedChunks?: boolean } = {},
  ): ExtractExecutionOutcome {
    return this.deps.db.transaction(() => {
      if (opts.deleteStagedChunks) {
        this.deps.db.run(
          `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ? AND attempt_token = ? AND published = 0`,
          versionId,
          generation,
          leaseOwner,
        );
      }
      if (opts.derivId) {
        this.deps.quota.moveDerivativeToCleanup(opts.derivId, "superseded_derivative");
      }
      if (reason === "lease_lost" || !this.deps.jobs.holdsLease(jobId, leaseOwner)) {
        return { status: "stale" as const };
      }
      const ts = this.nowIso();
      this.deps.jobs.cancelClaimed(jobId, leaseOwner);
      if (reason === "disabled") {
        this.deps.db.run(
          `UPDATE tal_file_documents
           SET status = CASE
                 WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
                 ELSE 'cancelled'
               END,
               pending_generation = NULL,
               active_attempt_token = NULL,
               diagnostic = 'File processing was disabled in Settings.',
               updated_at = ?
           WHERE version_id = ? AND pending_generation = ?`,
          ts,
          versionId,
          generation,
        );
      }
      return { status: "settled" as const, jobStatus: "cancelled" as const };
    });
  }

  /**
   * Executes one claimed `extract` job with strict monotonic generation + attempt lease fencing.
   * Revalidates eligibility at every asynchronous I/O boundary and atomically settles both
   * `tal_file_documents` and `tal_file_jobs`.
   */
  async executeJob(
    job: Pick<JobRow, "id" | "target_id" | "version_id" | "generation"> & { lease_owner?: string | null },
    leaseOwnerArg?: string,
  ): Promise<ExtractExecutionOutcome> {
    const leaseOwner = leaseOwnerArg ?? job.lease_owner ?? "worker";
    const versionId = job.version_id ?? job.target_id;
    const storage = this.deps.getStorage();
    if (!storage) {
      return this.settleFailure(job.id, versionId, job.generation, leaseOwner, {
        code: "STORAGE_UNAVAILABLE",
        message: "Storage binding unavailable",
        retryable: true,
        terminalDocStatus: "unavailable",
      });
    }

    const startState = this.deps.db.transaction(() => {
      if (!this.deps.jobs.holdsLease(job.id, leaseOwner)) {
        return { kind: "stale" as const };
      }
      if (!this.deps.isEnabled()) {
        this.deps.jobs.cancelClaimed(job.id, leaseOwner);
        this.deps.db.run(
          `UPDATE tal_file_documents
           SET status = CASE
                 WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
                 ELSE 'cancelled'
               END,
               pending_generation = NULL,
               active_attempt_token = NULL,
               diagnostic = 'File processing was disabled in Settings.',
               updated_at = ?
           WHERE version_id = ? AND pending_generation = ?`,
          this.nowIso(),
          versionId,
          job.generation,
        );
        return { kind: "settled_cancelled" as const };
      }
      const version = this.deps.files.getVersionRow(versionId);
      if (version?.state !== "ready") {
        this.deps.jobs.cancelClaimed(job.id, leaseOwner);
        return { kind: "settled_cancelled" as const };
      }
      const file = this.deps.files.getRow(version.file_id);
      if (file?.state !== "active") {
        this.deps.jobs.cancelClaimed(job.id, leaseOwner);
        return { kind: "settled_cancelled" as const };
      }
      const doc = this.deps.files.getDocument(version.id);
      if (!doc || doc.pending_generation !== job.generation) {
        this.deps.jobs.cancelClaimed(job.id, leaseOwner);
        return { kind: "settled_cancelled" as const };
      }

      // Enforce daily processing attempt budget on actual execution attempt.
      try {
        this.deps.quota.checkAndChargeProcessingJob();
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Daily document processing budget reached.";
        return { kind: "budget_exceeded" as const, message: msg };
      }

      this.deps.db.run(
        `UPDATE tal_file_documents
         SET status = 'processing', active_attempt_token = ?, updated_at = ?
         WHERE version_id = ? AND pending_generation = ?`,
        leaseOwner,
        this.nowIso(),
        version.id,
        job.generation,
      );
      return { kind: "ok" as const, file, version, doc };
    });

    if (startState.kind === "stale") return { status: "stale" };
    if (startState.kind === "settled_cancelled") return { status: "settled", jobStatus: "cancelled" };
    if (startState.kind === "budget_exceeded") {
      return this.settleFailure(job.id, versionId, job.generation, leaseOwner, {
        code: "BUDGET_EXCEEDED",
        message: startState.message,
        retryable: false,
        terminalDocStatus: "failed",
      });
    }

    const { file, version } = startState;
    const policy = classifyFileFormat(version.detected_mime, version.declared_mime);
    if (policy.extractMode === "none") {
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "UNSUPPORTED",
        message: "Format does not support text extraction.",
        retryable: false,
        terminalDocStatus: "unsupported",
      });
    }
    if (version.size_bytes > FILE_LIMITS.maxExtractBytes) {
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "TOO_LARGE",
        message: "File exceeds maximum extraction input size.",
        retryable: false,
        terminalDocStatus: "failed",
      });
    }

    try {
      this.deps.quota.recordOp("class_b", 1);
    } catch (error) {
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "DAILY_OPS_LIMIT",
        message: error instanceof Error ? error.message : "Daily storage read limit reached.",
        retryable: false,
        terminalDocStatus: "failed",
      });
    }

    let obj: Awaited<ReturnType<FileStorage["get"]>>;
    try {
      obj = await storage.get(version.object_key);
    } catch {
      this.deps.quota.recordStorageDegraded();
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "STORAGE_READ_FAILED",
        message: "Transient R2 read failure",
        retryable: true,
        terminalDocStatus: "unavailable",
      });
    }
    if (!obj) {
      this.deps.quota.markVersionMissing(file.id, version.id);
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "OBJECT_MISSING",
        message: "Original file object is missing from storage.",
        retryable: false,
        terminalDocStatus: "unavailable",
      });
    }
    this.deps.quota.recordStorageOk();

    // Boundary 1: revalidate after R2 read before streaming/converting.
    const checkAfterRead = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
    if (!checkAfterRead.ok) {
      await obj.body.cancel().catch(() => {});
      return this.settleFenceAbort(job.id, version.id, job.generation, leaseOwner, checkAfterRead.reason);
    }

    let extractedMarkdown = "";
    let converterId = "native:utf8";
    let truncated = false;
    let truncationReason: string | null = null;

    try {
      if (policy.extractMode === "native_text") {
        const maxRead = FILE_LIMITS.maxExtractedUtf8Bytes;
        const reader = obj.body.getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const remaining = maxRead - total;
          if (value.byteLength > remaining) {
            if (remaining > 0) parts.push(value.subarray(0, remaining));
            total = maxRead;
            truncated = true;
            truncationReason = "output_size_limit";
            await reader.cancel().catch(() => {});
            break;
          }
          parts.push(value);
          total += value.byteLength;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
          merged.set(p, offset);
          offset += p.byteLength;
        }
        let end = merged.byteLength;
        if (truncated) {
          while (end > 0 && (merged[end - 1]! & 0xc0) === 0x80) end--;
          if (end > 0 && (merged[end - 1]! & 0x80) !== 0) end--;
        }
        extractedMarkdown = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false })
          .decode(merged.subarray(0, end))
          .replaceAll("\0", "");
      } else {
        const converter = this.deps.getConverter();
        if (!converter) {
          await obj.body.cancel().catch(() => {});
          return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
            code: "AI_UNAVAILABLE",
            message: "Document conversion is unavailable.",
            retryable: false,
            terminalDocStatus: "unavailable",
          });
        }
        const reader = obj.body.getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > FILE_LIMITS.maxExtractBytes) {
            await reader.cancel().catch(() => {});
            return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
              code: "TOO_LARGE",
              message: "Input stream exceeded extraction byte limit.",
              retryable: false,
              terminalDocStatus: "failed",
            });
          }
          parts.push(value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
          bytes.set(p, offset);
          offset += p.byteLength;
        }

        // Charge actual cloud Workers AI conversion attempt against AI budget before invoking provider.
        if (this.deps.chargeCloudAiAttempt && !this.deps.chargeCloudAiAttempt()) {
          return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
            code: "BUDGET_EXCEEDED",
            message: "Daily AI request limit reached. Adjust it in Settings → AI.",
            retryable: false,
            terminalDocStatus: "failed",
          });
        }

        const converted = await converter({
          name: file.name,
          mimeType: version.detected_mime,
          bytes,
        });
        converterId = converted.converter;
        const capped = truncateUtf8Bytes(converted.markdown, FILE_LIMITS.maxExtractedUtf8Bytes);
        extractedMarkdown = capped.text;
        if (capped.truncated || converted.truncated) {
          truncated = true;
          truncationReason = converted.truncationReason ?? "output_size_limit";
        }
      }
    } catch (error) {
      const classified = classifyConversionError(error);
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: classified.code,
        message: classified.message,
        retryable: classified.retryable,
        terminalDocStatus: classified.docStatus,
      });
    }

    // Boundary 2: revalidate after conversion BEFORE reserving or writing derivative.
    const checkAfterConvert = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
    if (!checkAfterConvert.ok) {
      return this.settleFenceAbort(job.id, version.id, job.generation, leaseOwner, checkAfterConvert.reason);
    }

    // Reserve derivative atomically before R2 put so reservation failures NEVER corrupt unrelated derivative accounting.
    const derivativeBytes = encoder.encode(extractedMarkdown);
    const artifactId = newId();
    const derivKey = derivedObjectKey(storage.installationId, version.id, job.generation, artifactId);
    const derivId = newId();

    try {
      const reserved = this.deps.db.transaction(() => {
        const auth = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
        if (!auth.ok) return auth;
        const tsStage = this.nowIso();
        this.deps.quota.reserveDerivative(derivativeBytes.byteLength);
        this.deps.db.run(
          `INSERT INTO tal_file_derivatives (
            id, version_id, generation, attempt_token, kind, object_key, size_bytes, state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'extracted_markdown', ?, ?, 'staging', ?, ?)`,
          derivId,
          version.id,
          job.generation,
          leaseOwner,
          derivKey,
          derivativeBytes.byteLength,
          tsStage,
          tsStage,
        );
        this.deps.quota.recordOp("class_a", 1);
        return { ok: true as const, holdsLease: true, reason: "ok" as const };
      });
      if (!reserved.ok) {
        return this.settleFenceAbort(job.id, version.id, job.generation, leaseOwner, reserved.reason);
      }
    } catch (error) {
      // Transaction rolled back completely: zero derivative bytes allocated, zero R2 writes performed.
      const isQuota = error instanceof AppError && (error.reason === "FILES_QUOTA_EXCEEDED" || error.reason === "FILES_DAILY_OPS_LIMIT");
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: isQuota ? (error.reason ?? "QUOTA_EXCEEDED") : "DERIVATIVE_RESERVE_FAILED",
        message: error instanceof Error ? error.message.slice(0, 200) : "Failed to reserve derivative storage.",
        retryable: !isQuota,
        terminalDocStatus: "failed",
      });
    }

    try {
      await storage.put(derivKey, derivativeBytes, { contentType: "text/markdown; charset=utf-8", onlyIfAbsent: true });
    } catch (error) {
      this.deps.quota.recordStorageDegraded();
      return this.settleFailure(job.id, version.id, job.generation, leaseOwner, {
        code: "DERIVATIVE_WRITE_FAILED",
        message: error instanceof Error ? error.message.slice(0, 200) : "Failed to save extracted derivative.",
        retryable: true,
        terminalDocStatus: "failed",
        cleanupAttempt: { derivId },
      });
    }
    this.deps.quota.recordStorageOk();

    // Boundary 3: revalidate after derivative write before staging chunks.
    const checkAfterDeriv = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
    if (!checkAfterDeriv.ok) {
      return this.settleFenceAbort(job.id, version.id, job.generation, leaseOwner, checkAfterDeriv.reason, {
        derivId,
      });
    }

    const { chunks, truncatedByChunkCap } = chunkDocumentText(extractedMarkdown);
    if (truncatedByChunkCap) {
      truncated = true;
      truncationReason = truncationReason ?? "chunk_limit";
    }
    const totalIndexedBytes = chunks.reduce((sum, c) => sum + c.byte_length, 0);

    // Stage unpublished chunks tagged with attempt_token in bounded batches, revalidating lease each batch.
    const BATCH_SIZE = 32;
    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batch = chunks.slice(i, i + BATCH_SIZE);
      const batchAuth = this.deps.db.transaction(() => {
        const auth = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
        if (!auth.ok) return auth;
        for (const chunk of batch) {
          this.deps.db.run(
            `INSERT INTO tal_file_chunks (
              id, version_id, generation, attempt_token, ordinal, heading, page_locator, text, byte_length, published
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            newId(),
            version.id,
            job.generation,
            leaseOwner,
            chunk.ordinal,
            chunk.heading,
            chunk.page_locator,
            chunk.text,
            chunk.byte_length,
          );
        }
        return { ok: true as const, holdsLease: true, reason: "ok" as const };
      });
      if (!batchAuth.ok) {
        return this.settleFenceAbort(job.id, version.id, job.generation, leaseOwner, batchAuth.reason, {
          derivId,
          deleteStagedChunks: true,
        });
      }
    }

    // Final atomic publication fenced by BOTH monotonic generation AND active attempt lease ownership.
    const published = this.deps.db.transaction(() => {
      const auth = this.stillAuthorized(file.id, version.id, job.generation, job.id, leaseOwner);
      if (!auth.ok) {
        // Delete ONLY this attempt's unpublished chunks & staged derivative — never touch another attempt's work!
        this.deps.db.run(
          `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ? AND attempt_token = ? AND published = 0`,
          version.id,
          job.generation,
          leaseOwner,
        );
        this.deps.quota.moveDerivativeToCleanup(derivId, "superseded_derivative");
        if (auth.reason !== "lease_lost" && auth.holdsLease) {
          this.deps.jobs.cancelClaimed(job.id, leaseOwner);
          if (auth.reason === "disabled") {
            this.deps.db.run(
              `UPDATE tal_file_documents
               SET status = CASE
                     WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
                     ELSE 'cancelled'
                   END,
                   pending_generation = NULL,
                   active_attempt_token = NULL,
                   diagnostic = 'File processing was disabled in Settings.',
                   updated_at = ?
               WHERE version_id = ? AND pending_generation = ?`,
              this.nowIso(),
              version.id,
              job.generation,
            );
          }
          return { outcome: { status: "settled" as const, jobStatus: "cancelled" as const } };
        }
        return { outcome: { status: "stale" as const } };
      }

      const curDoc = this.deps.files.getDocument(version.id)!;
      const ts = this.nowIso();
      const previousIndexed = curDoc.indexed_bytes;
      const netDelta = totalIndexedBytes - previousIndexed;
      if (netDelta > 0 && !this.deps.quota.indexingAvailable(netDelta)) {
        this.deps.db.run(
          `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ? AND attempt_token = ? AND published = 0`,
          version.id,
          job.generation,
          leaseOwner,
        );
        this.deps.quota.moveDerivativeToCleanup(derivId, "index_full_derivative");
        this.deps.jobs.fail(job.id, leaseOwner, {
          code: "INDEX_FULL",
          message: "Document index capacity reached",
          retryable: false,
        });
        this.deps.db.run(
          `UPDATE tal_file_documents
           SET status = CASE
                 WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
                 ELSE 'failed'
               END,
               pending_generation = NULL,
               active_attempt_token = NULL,
               diagnostic = ?,
               updated_at = ?
           WHERE version_id = ? AND pending_generation = ?`,
          "Document search index capacity is full. Original file remains downloadable.",
          ts,
          version.id,
          job.generation,
        );
        return { outcome: { status: "settled" as const, jobStatus: "failed" as const } };
      }

      // Publish ONLY this attempt's chunks (fires FTS5 insert triggers) and remove all older/other chunks for version.
      this.deps.db.run(
        `UPDATE tal_file_chunks SET published = 1 WHERE version_id = ? AND generation = ? AND attempt_token = ?`,
        version.id,
        job.generation,
        leaseOwner,
      );
      this.deps.db.run(
        `DELETE FROM tal_file_chunks WHERE version_id = ? AND NOT (generation = ? AND COALESCE(attempt_token, '') = ?)`,
        version.id,
        job.generation,
        leaseOwner,
      );

      // Activate this derivative and atomically transition any prior active/staging derivatives to cleanup.
      const oldDerivs = this.deps.db.all<{ id: string }>(
        `SELECT id FROM tal_file_derivatives WHERE version_id = ? AND id <> ? AND state IN ('staging','active')`,
        version.id,
        derivId,
      );
      for (const old of oldDerivs) {
        this.deps.quota.moveDerivativeToCleanup(old.id, "superseded_derivative");
      }
      this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'active', updated_at = ? WHERE id = ?`, ts, derivId);

      this.deps.quota.adjustIndexedBytes(netDelta);

      const finalStatus = truncated ? "ready_partial" : "ready";
      this.deps.db.run(
        `UPDATE tal_file_documents
         SET active_generation = ?, pending_generation = NULL, active_attempt_token = NULL,
             converter = ?, status = ?, source_digest = ?,
             truncated = ?, truncation_reason = ?, diagnostic = NULL,
             indexed_bytes = ?, chunk_count = ?, processed_at = ?, updated_at = ?
         WHERE version_id = ?`,
        job.generation,
        converterId,
        finalStatus,
        version.sha256,
        truncated ? 1 : 0,
        truncationReason,
        totalIndexedBytes,
        chunks.length,
        ts,
        ts,
        version.id,
      );
      this.deps.jobs.complete(job.id, leaseOwner, { ok: true, status: finalStatus, chunks: chunks.length });
      this.deps.activity.record("file.processed", `Processed file ${file.id} (status: ${finalStatus}, chunks: ${chunks.length})`);
      return { outcome: { status: "completed" as const } };
    });

    return published.outcome;
  }
}
