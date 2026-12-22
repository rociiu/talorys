import {
  FILE_LIMITS,
  type FileJob,
  type FileProcessingSummary,
} from "@talorys/shared";
import { type Database, newId, now } from "../db/database";
import { AppError, NotFoundError, ValidationError } from "../api/errors";
import { type FileRepository, presentDocument } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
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
      const msg = typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : "Conversion provider rejected this document.";
      throw new AppError("UNSUPPORTED_MEDIA_TYPE", msg.slice(0, 200), undefined, undefined, "FILES_UNSUPPORTED_FORMAT");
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
        // Prefer breaking at paragraph, newline, or word boundary near the target length.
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
  onJobQueued?: () => void;
}

/**
 * Bounded on-demand document extraction & generation-fenced SQLite FTS5 indexing.
 * Extraction is completely independent of binary storage: failure never invalidates the original.
 */
export class DocumentProcessor {
  constructor(private readonly deps: DocumentProcessorDeps) {}

  getStatus(versionId: string): FileProcessingSummary | null {
    const row = this.deps.files.getDocument(versionId);
    return row ? presentDocument(row) : null;
  }

  /**
   * Validates format, input cap, AI consent/availability, processing & index budgets,
   * then atomically advances `pending_generation` and enqueues a durable `extract` job.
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
      if (existingDoc && (existingDoc.status === "queued" || existingDoc.status === "processing") && existingDoc.pending_generation) {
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

      this.deps.quota.checkAndChargeProcessingJob();

      const nextGen = Math.max(existingDoc?.active_generation ?? 0, existingDoc?.pending_generation ?? 0) + 1;
      const ts = now();
      this.deps.db.run(
        `INSERT INTO tal_file_documents (version_id, active_generation, pending_generation, status, diagnostic, updated_at)
         VALUES (?, 0, ?, 'queued', NULL, ?)
         ON CONFLICT(version_id) DO UPDATE SET
           pending_generation = excluded.pending_generation,
           status = 'queued',
           diagnostic = NULL,
           updated_at = excluded.updated_at`,
        version.id,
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
   * Executes one claimed `extract` job with generation fencing.
   * Writes canonical extracted Markdown to R2, stages unpublished chunks, and atomically publishes
   * ONLY if the file/version is still active and `pending_generation === job.generation`.
   */
  async executeJob(job: { id: string; target_id: string; version_id: string | null; generation: number }): Promise<{
    status: "completed" | "cancelled" | "failed";
    retryable?: boolean;
    code?: string;
    message?: string;
  }> {
    const storage = this.deps.getStorage();
    if (!storage) {
      return { status: "failed", retryable: true, code: "STORAGE_UNAVAILABLE", message: "Storage binding unavailable" };
    }
    const versionId = job.version_id ?? job.target_id;
    const initialCheck = this.deps.db.transaction(() => {
      const version = this.deps.files.getVersionRow(versionId);
      if (!version || version.state !== "ready") return null;
      const file = this.deps.files.getRow(version.file_id);
      if (!file || file.state !== "active") return null;
      const doc = this.deps.files.getDocument(version.id);
      if (!doc || doc.pending_generation !== job.generation) return null;
      this.deps.db.run(
        `UPDATE tal_file_documents SET status = 'processing', updated_at = ? WHERE version_id = ? AND pending_generation = ?`,
        now(),
        version.id,
        job.generation,
      );
      return { file, version, doc };
    });

    if (!initialCheck) {
      return { status: "cancelled" };
    }

    const { file, version } = initialCheck;
    const policy = classifyFileFormat(version.detected_mime, version.declared_mime);
    if (policy.extractMode === "none") {
      this.markTerminalStatus(version.id, job.generation, "unsupported", "Format does not support text extraction.");
      return { status: "completed" };
    }
    if (version.size_bytes > FILE_LIMITS.maxExtractBytes) {
      this.markTerminalStatus(version.id, job.generation, "failed", "File exceeds maximum extraction input size.");
      return { status: "failed", retryable: false, code: "TOO_LARGE", message: "Input exceeds extraction cap" };
    }

    this.deps.quota.recordOp("class_b", 1);
    let obj: Awaited<ReturnType<FileStorage["get"]>>;
    try {
      obj = await storage.get(version.object_key);
    } catch {
      this.deps.quota.recordStorageDegraded();
      return { status: "failed", retryable: true, code: "STORAGE_READ_FAILED", message: "Transient R2 read failure" };
    }
    if (!obj) {
      this.markTerminalStatus(version.id, job.generation, "unavailable", "Original file object is missing from storage.");
      return { status: "failed", retryable: false, code: "OBJECT_MISSING", message: "Original object missing" };
    }
    this.deps.quota.recordStorageOk();

    let extractedMarkdown = "";
    let converterId = "native:utf8";
    let truncated = false;
    let truncationReason: string | null = null;

    try {
      if (policy.extractMode === "native_text") {
        // Stream and cap natively without buffering more than maxExtractedUtf8Bytes + small margin.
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
        // Trim any incomplete trailing UTF-8 sequence caused by exact byte slicing.
        let end = merged.byteLength;
        if (truncated) {
          while (end > 0 && (merged[end - 1]! & 0xc0) === 0x80) end--;
          if (end > 0 && (merged[end - 1]! & 0x80) !== 0) end--;
        }
        extractedMarkdown = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged.subarray(0, end)).replaceAll("\0", "");
      } else {
        const converter = this.deps.getConverter();
        if (!converter) {
          await obj.body.cancel().catch(() => {});
          this.markTerminalStatus(version.id, job.generation, "unavailable", "Document conversion is unavailable.");
          return { status: "failed", retryable: false, code: "AI_UNAVAILABLE", message: "Converter unavailable" };
        }
        // Read bounded original bytes (already verified <= maxExtractBytes = 10 MiB).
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
            this.markTerminalStatus(version.id, job.generation, "failed", "Input stream exceeded extraction byte limit.");
            return { status: "failed", retryable: false, code: "TOO_LARGE", message: "Stream exceeded extraction cap" };
          }
          parts.push(value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
          bytes.set(p, offset);
          offset += p.byteLength;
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
      if (error instanceof AppError && error.reason === "FILES_UNSUPPORTED_FORMAT") {
        this.markTerminalStatus(version.id, job.generation, "unsupported", error.message);
        return { status: "failed", retryable: false, code: "UNSUPPORTED", message: error.message };
      }
      const message = error instanceof Error ? error.message.slice(0, 200) : "Extraction error";
      this.markTerminalStatus(version.id, job.generation, "failed", message);
      return { status: "failed", retryable: true, code: "CONVERSION_ERROR", message };
    }

    // Store canonical extracted Markdown derivative in R2 before chunk publication.
    const derivativeBytes = encoder.encode(extractedMarkdown);
    const artifactId = newId();
    const derivKey = derivedObjectKey(storage.installationId, version.id, job.generation, artifactId);
    const derivId = newId();
    const tsStage = now();

    try {
      this.deps.quota.reserveDerivative(derivativeBytes.byteLength);
      this.deps.db.run(
        `INSERT INTO tal_file_derivatives (id, version_id, generation, kind, object_key, size_bytes, state, created_at, updated_at)
         VALUES (?, ?, ?, 'extracted_markdown', ?, ?, 'staging', ?, ?)`,
        derivId,
        version.id,
        job.generation,
        derivKey,
        derivativeBytes.byteLength,
        tsStage,
        tsStage,
      );
      this.deps.quota.recordOp("class_a", 1);
      await storage.put(derivKey, derivativeBytes, { contentType: "text/markdown; charset=utf-8", onlyIfAbsent: true });
    } catch (error) {
      // Queue cleanup of staged derivative key on error.
      this.deps.db.transaction(() => {
        this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE id = ?`, now(), derivId);
        this.deps.jobs.enqueueCleanup(derivKey, "failed_derivative", derivativeBytes.byteLength);
        this.deps.quota.moveCommittedToCleanup(0, { derivativeBytes: derivativeBytes.byteLength });
      });
      const msg = error instanceof AppError ? error.message : "Failed to save extracted derivative";
      return { status: "failed", retryable: !(error instanceof AppError && error.reason === "FILES_QUOTA_EXCEEDED"), code: "DERIVATIVE_ERROR", message: msg };
    }

    // Chunk text and verify aggregate index budget before publishing.
    const { chunks, truncatedByChunkCap } = chunkDocumentText(extractedMarkdown);
    if (truncatedByChunkCap) {
      truncated = true;
      truncationReason = truncationReason ?? "chunk_limit";
    }
    const totalIndexedBytes = chunks.reduce((sum, c) => sum + c.byte_length, 0);

    // Stage unpublished chunks in bounded batches, then publish atomically if generation fence holds.
    const BATCH_SIZE = 32;
    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batch = chunks.slice(i, i + BATCH_SIZE);
      this.deps.db.transaction(() => {
        for (const chunk of batch) {
          this.deps.db.run(
            `INSERT INTO tal_file_chunks (id, version_id, generation, ordinal, heading, page_locator, text, byte_length, published)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            newId(),
            version.id,
            job.generation,
            chunk.ordinal,
            chunk.heading,
            chunk.page_locator,
            chunk.text,
            chunk.byte_length,
          );
        }
      });
    }

    // Final atomic publication with strict generation & active-state fence.
    const published = this.deps.db.transaction(() => {
      const curFile = this.deps.files.getRow(file.id);
      const curVersion = this.deps.files.getVersionRow(version.id);
      const curDoc = this.deps.files.getDocument(version.id);
      const ts = now();

      const stillEligible =
        curFile
        && curFile.state === "active"
        && curVersion
        && curVersion.state === "ready"
        && curDoc
        && curDoc.pending_generation === job.generation;

      if (!stillEligible) {
        // Stale or cancelled generation: discard unpublished chunks and schedule cleanup of staged derivative.
        this.deps.db.run(`DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ?`, version.id, job.generation);
        this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE id = ?`, ts, derivId);
        this.deps.jobs.enqueueCleanup(derivKey, "superseded_derivative", derivativeBytes.byteLength);
        this.deps.quota.moveCommittedToCleanup(0, { derivativeBytes: derivativeBytes.byteLength });
        return { ok: false as const, reason: "fenced" };
      }

      const previousIndexed = curDoc.indexed_bytes;
      const netDelta = totalIndexedBytes - previousIndexed;
      if (netDelta > 0 && !this.deps.quota.indexingAvailable(netDelta)) {
        this.deps.db.run(`DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ?`, version.id, job.generation);
        this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE id = ?`, ts, derivId);
        this.deps.jobs.enqueueCleanup(derivKey, "index_full_derivative", derivativeBytes.byteLength);
        this.deps.quota.moveCommittedToCleanup(0, { derivativeBytes: derivativeBytes.byteLength });
        this.deps.db.run(
          `UPDATE tal_file_documents SET status = 'failed', pending_generation = NULL, diagnostic = ?, updated_at = ? WHERE version_id = ?`,
          "Document search index capacity is full. Original file remains downloadable.",
          ts,
          version.id,
        );
        return { ok: false as const, reason: "index_full" };
      }

      // Publish new generation chunks (fires FTS5 insert triggers) and remove superseded chunks.
      this.deps.db.run(
        `UPDATE tal_file_chunks SET published = 1 WHERE version_id = ? AND generation = ?`,
        version.id,
        job.generation,
      );
      this.deps.db.run(
        `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation <> ?`,
        version.id,
        job.generation,
      );

      // Activate new derivative and queue physical cleanup of any older generation derivatives.
      const oldDerivs = this.deps.db.all<{ id: string; object_key: string; size_bytes: number }>(
        `SELECT id, object_key, size_bytes FROM tal_file_derivatives WHERE version_id = ? AND id <> ? AND state IN ('staging','active')`,
        version.id,
        derivId,
      );
      for (const old of oldDerivs) {
        this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE id = ?`, ts, old.id);
        this.deps.jobs.enqueueCleanup(old.object_key, "superseded_derivative", old.size_bytes);
        this.deps.quota.moveCommittedToCleanup(0, { derivativeBytes: old.size_bytes });
      }
      this.deps.db.run(`UPDATE tal_file_derivatives SET state = 'active', updated_at = ? WHERE id = ?`, ts, derivId);

      this.deps.quota.adjustIndexedBytes(netDelta);

      const finalStatus = truncated ? "ready_partial" : "ready";
      this.deps.db.run(
        `UPDATE tal_file_documents
         SET active_generation = ?, pending_generation = NULL, converter = ?, status = ?, source_digest = ?,
             truncated = ?, truncation_reason = ?, diagnostic = NULL, indexed_bytes = ?, chunk_count = ?, processed_at = ?, updated_at = ?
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
      this.deps.activity.record("file.processed", `Processed file ${file.id} (status: ${finalStatus}, chunks: ${chunks.length})`);
      return { ok: true as const };
    });

    if (!published.ok) {
      return published.reason === "index_full"
        ? { status: "failed", retryable: false, code: "INDEX_FULL", message: "Document index capacity reached" }
        : { status: "cancelled" };
    }
    return { status: "completed" };
  }

  private markTerminalStatus(versionId: string, generation: number, status: "failed" | "unsupported" | "unavailable", diagnostic: string): void {
    this.deps.db.run(
      `UPDATE tal_file_documents
       SET status = CASE WHEN active_generation > 0 THEN status ELSE ? END,
           pending_generation = NULL,
           diagnostic = ?,
           updated_at = ?
       WHERE version_id = ? AND pending_generation = ?`,
      status,
      diagnostic.slice(0, 240),
      now(),
      versionId,
      generation,
    );
  }
}
