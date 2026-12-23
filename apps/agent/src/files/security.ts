import { createHash } from "node:crypto";
import { FILE_LIMITS, type FilePreviewKind } from "@talorys/shared";
import { AppError, ValidationError } from "../api/errors";

export type ExtractMode = "native_text" | "workers_ai" | "workers_ai_image" | "none";

export interface FormatPolicy {
  previewKind: FilePreviewKind;
  extractMode: ExtractMode;
  category: "documents" | "images" | "other";
  safeInline: boolean;
}

const TEXT_MIMES = new Set([
  "text/plain",
  "text/csv",
  "application/csv",
  "application/json",
  "text/tab-separated-values",
]);

const MARKDOWN_MIMES = new Set(["text/markdown", "text/x-markdown"]);

const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

const OFFICE_DOC_MIMES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const MACRO_OR_UNSUPPORTED_OFFICE_EXTS = new Set(["docm", "xlsm", "pptm", "pptx", "odt", "ods", "doc", "xls", "ppt"]);

const UNSAFE_INLINE_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/ecmascript",
  "application/x-httpd-php",
  "application/x-msdownload",
  "application/x-executable",
  "application/zip",
  "application/x-zip-compressed",
]);

export function normalizeMime(mime: string | null | undefined): string {
  if (!mime) return "application/octet-stream";
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base) ? base : "application/octet-stream";
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

function startsWithBytes(buf: Uint8Array, sig: readonly number[], offset = 0): boolean {
  if (buf.byteLength < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function looksLikeUtf8Text(buf: Uint8Array): boolean {
  if (buf.byteLength === 0) return true;
  // Reject NUL bytes or excessive non-printable control characters.
  let control = 0;
  for (let i = 0; i < buf.byteLength; i++) {
    const b = buf[i]!;
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) control++;
  }
  if (control / buf.byteLength > 0.02) return false;
  try {
    // Allow incomplete multibyte char at the end of a bounded prefix slice by trimming up to 3 trailing bytes.
    const limit = buf.byteLength;
    for (let trim = 0; trim <= Math.min(3, limit); trim++) {
      try {
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf.subarray(0, limit - trim));
        return true;
      } catch {
        /* try trimming trailing partial multibyte sequence */
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Bounded magic-byte MIME detection over the first <= 4 KiB of a stream.
 * Never trusts an extension or declared MIME over active-content signatures (HTML/SVG/executables/ZIP).
 */
export function sniffMime(prefix: Uint8Array, declaredMime: string, fileName: string): string {
  const declared = normalizeMime(declaredMime);
  const ext = extensionOf(fileName);

  // 1. Magic byte signatures for binaries.
  if (startsWithBytes(prefix, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "application/pdf";
  }
  if (startsWithBytes(prefix, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWithBytes(prefix, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    startsWithBytes(prefix, [0x52, 0x49, 0x46, 0x46])
    && startsWithBytes(prefix, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  if (startsWithBytes(prefix, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWithBytes(prefix, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return "image/gif";
  }
  // ELF / PE / Mach-O executables -> always opaque binary.
  if (
    startsWithBytes(prefix, [0x7f, 0x45, 0x4c, 0x46])
    || startsWithBytes(prefix, [0x4d, 0x5a])
    || startsWithBytes(prefix, [0xcf, 0xfa, 0xed, 0xfe])
    || startsWithBytes(prefix, [0xfe, 0xed, 0xfa, 0xcf])
  ) {
    return "application/octet-stream";
  }
  // ZIP / OOXML containers: only classify as DOCX/XLSX when ZIP magic, extension, and container signatures conservatively agree.
  // Macro-enabled formats (.docm/.xlsm/.pptm) and unsupported Office containers (.pptx/.odt/.ods) remain download-only application/zip.
  if (startsWithBytes(prefix, [0x50, 0x4b, 0x03, 0x04])) {
    if (MACRO_OR_UNSUPPORTED_OFFICE_EXTS.has(ext)) {
      return "application/zip";
    }
    const asciiSample = new TextDecoder("latin1").decode(prefix);
    const looksLikeOoxml =
      asciiSample.includes("[Content_Types].xml")
      || asciiSample.includes("_rels/")
      || asciiSample.includes("word/")
      || asciiSample.includes("xl/");
    if (
      ext === "docx"
      && (declared === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || declared === "application/octet-stream" || declared === "application/zip")
      && (looksLikeOoxml || prefix.byteLength < 64)
    ) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (
      ext === "xlsx"
      && (declared === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || declared === "application/octet-stream" || declared === "application/zip")
      && (looksLikeOoxml || prefix.byteLength < 64)
    ) {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    return "application/zip";
  }

  // 2. Text / markup inspection (bounded UTF-8 prefix).
  if (looksLikeUtf8Text(prefix)) {
    const sample = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(prefix).trimStart();
    const lower = sample.toLowerCase();
    // Detect HTML or SVG spoofing regardless of declared MIME or extension.
    if (
      lower.startsWith("<!doctype html")
      || lower.startsWith("<html")
      || lower.includes("<script")
      || lower.includes("<iframe")
      || lower.startsWith("<body")
    ) {
      return "text/html";
    }
    if (
      lower.startsWith("<svg")
      || (lower.startsWith("<?xml") && lower.includes("<svg"))
    ) {
      return "image/svg+xml";
    }
    if (declared === "text/html" || declared === "image/svg+xml" || declared === "application/xhtml+xml") {
      return declared;
    }
    if (MARKDOWN_MIMES.has(declared) || ext === "md" || ext === "markdown") {
      return "text/markdown";
    }
    if (declared === "application/json" || ext === "json") {
      return "application/json";
    }
    if (declared === "text/csv" || declared === "application/csv" || ext === "csv") {
      return "text/csv";
    }
    if (declared === "text/plain" || ext === "txt" || ext === "log" || ext === "tsv") {
      return "text/plain";
    }
  }

  // Never trust an image or PDF declaration when magic bytes did not match.
  if (IMAGE_MIMES.has(declared) || declared === "application/pdf") {
    return "application/octet-stream";
  }
  return UNSAFE_INLINE_MIMES.has(declared) ? declared : "application/octet-stream";
}

/**
 * Policy matrix per Section 9.1: strictly separates storage, safe preview, and extraction support.
 */
export function classifyFileFormat(detectedMime: string, declaredMime?: string): FormatPolicy {
  const mime = normalizeMime(detectedMime);
  const declared = normalizeMime(declaredMime ?? mime);

  if (UNSAFE_INLINE_MIMES.has(mime) || UNSAFE_INLINE_MIMES.has(declared)) {
    return { previewKind: "none", extractMode: "none", category: "other", safeInline: false };
  }
  if (MARKDOWN_MIMES.has(mime)) {
    return { previewKind: "markdown", extractMode: "native_text", category: "documents", safeInline: true };
  }
  if (TEXT_MIMES.has(mime)) {
    return { previewKind: "text", extractMode: "native_text", category: "documents", safeInline: true };
  }
  if (IMAGE_MIMES.has(mime)) {
    return { previewKind: "image", extractMode: "workers_ai_image", category: "images", safeInline: true };
  }
  if (OFFICE_DOC_MIMES.has(mime)) {
    return { previewKind: "none", extractMode: "workers_ai", category: "documents", safeInline: false };
  }
  return { previewKind: "none", extractMode: "none", category: "other", safeInline: false };
}

/** Safe MIME returned on authenticated downloads: never serves executable markup as inline HTML/SVG. */
export function safeDownloadMime(detectedMime: string): string {
  const mime = normalizeMime(detectedMime);
  if (UNSAFE_INLINE_MIMES.has(mime)) return "application/octet-stream";
  return mime;
}

/**
 * Builds a hardened Content-Disposition header with ASCII fallback and RFC 5987 UTF-8 filename*.
 * Strips quotes, control chars, newlines, and path separators to defeat header injection.
 */
export function contentDispositionAttachment(filename: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip control characters for header injection defense.
  const cleaned = filename.replace(/[\u0000-\u001f\u007f/\\]+/g, "_").trim() || "download";
  const asciiFallback = cleaned
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;]/g, "_")
    .slice(0, 120) || "download";
  const encoded = encodeURIComponent(cleaned).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export interface ByteRange {
  start: number;
  end: number;
  length: number;
}

/**
 * Parses a single HTTP `Range: bytes=...` header against a known `totalSize`.
 * Rejects multi-range headers and malformed syntax with 416/400 consistently.
 */
export function parseSingleByteRange(header: string | null | undefined, totalSize: number): ByteRange | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    throw new AppError("RANGE_NOT_SATISFIABLE", "Only byte ranges are supported.", undefined, {
      "content-range": `bytes */${totalSize}`,
    });
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    throw new AppError("RANGE_NOT_SATISFIABLE", "Multiple byte ranges are not supported.", undefined, {
      "content-range": `bytes */${totalSize}`,
    });
  }
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === "" && match[2] === "")) {
    throw new AppError("RANGE_NOT_SATISFIABLE", "Invalid byte range.", undefined, {
      "content-range": `bytes */${totalSize}`,
    });
  }
  if (totalSize <= 0) {
    throw new AppError("RANGE_NOT_SATISFIABLE", "Requested range cannot be satisfied.", undefined, {
      "content-range": "bytes */0",
    });
  }

  let start: number;
  let end: number;
  if (match[1] === "") {
    // Suffix range: bytes=-N
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw new AppError("RANGE_NOT_SATISFIABLE", "Invalid suffix byte range.", undefined, {
        "content-range": `bytes */${totalSize}`,
      });
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? totalSize - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
      throw new AppError("RANGE_NOT_SATISFIABLE", "Requested range is outside file bounds.", undefined, {
        "content-range": `bytes */${totalSize}`,
      });
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end, length: end - start + 1 };
}

/** Security headers applied to all authenticated file binary downloads and previews. */
export function fileDownloadHeaders(opts: {
  filename: string;
  mimeType: string;
  contentLength: number;
  etag?: string | null;
  range?: ByteRange | null;
  totalSize?: number;
  sha256?: string | null;
  inline?: boolean;
}): Record<string, string> {
  const safeMime = safeDownloadMime(opts.mimeType);
  const headers: Record<string, string> = {
    "content-type": safeMime,
    "content-length": String(opts.contentLength),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "same-origin",
    "accept-ranges": "bytes",
    "content-disposition": opts.inline && classifyFileFormat(safeMime).safeInline ? "inline" : contentDispositionAttachment(opts.filename),
  };
  if (opts.etag) headers.etag = opts.etag;
  if (opts.sha256) headers["x-content-sha256"] = opts.sha256;
  if (opts.range && opts.totalSize !== undefined) {
    headers["content-range"] = `bytes ${opts.range.start}-${opts.range.end}/${opts.totalSize}`;
  }
  return headers;
}

export interface StreamInspectResult {
  readable: ReadableStream<Uint8Array>;
  done: Promise<{ observedBytes: number; sha256: string; prefix: Uint8Array }>;
  /** Aborts the pump and releases reader/writer if the consumer fails before draining `readable`. */
  abort: (reason?: unknown) => Promise<void>;
}

const SNIFF_PREFIX_BYTES = 4096;

/**
 * Wraps an incoming upload body in a known-length stream (`FixedLengthStream` when available in Workers)
 * while computing exact byte count, incremental SHA-256, and a bounded 4 KiB magic-byte prefix in O(1) memory.
 * Rejects short or oversized streams cleanly without buffering the full payload.
 */
export function createVerifiedUploadStream(
  source: ReadableStream<Uint8Array> | null,
  expectedBytes: number,
  maxBytes = FILE_LIMITS.maxOriginalBytes,
): StreamInspectResult {
  if (!source || typeof source.getReader !== "function") {
    throw new ValidationError("Upload body is required.", undefined, "FILES_UPLOAD_INVALID_STREAM");
  }
  if (source.locked) {
    throw new ValidationError("Upload body stream is already locked.", undefined, "FILES_UPLOAD_INVALID_STREAM");
  }
  if (!Number.isInteger(expectedBytes) || expectedBytes < 1) {
    throw new ValidationError("Empty files (0 bytes) are not supported.", { min_bytes: 1 }, "FILES_EMPTY_NOT_SUPPORTED");
  }
  if (expectedBytes > maxBytes) {
    throw new AppError("PAYLOAD_TOO_LARGE", "File exceeds the maximum allowed size.", { max_bytes: maxBytes }, undefined, "FILES_FILE_TOO_LARGE");
  }

  const FixedStreamCtor = (globalThis as unknown as { FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array> })
    .FixedLengthStream;
  const pipe = FixedStreamCtor ? new FixedStreamCtor(expectedBytes) : new TransformStream<Uint8Array, Uint8Array>();
  const writer = pipe.writable.getWriter();
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = source.getReader();
  } catch (err) {
    void writer.abort(err).catch(() => {});
    try {
      writer.releaseLock();
    } catch {
      /* ignore */
    }
    throw err;
  }

  let aborted = false;
  let abortReason: unknown = undefined;

  const abort = async (reason?: unknown): Promise<void> => {
    if (!aborted) {
      aborted = true;
      abortReason = reason;
    }
    await reader.cancel(reason).catch(() => {});
    await writer.abort(reason).catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      writer.releaseLock();
    } catch {
      /* ignore */
    }
  };

  const done = (async () => {
    const hash = createHash("sha256");
    const prefixBuf = new Uint8Array(SNIFF_PREFIX_BYTES);
    let prefixLen = 0;
    let observedBytes = 0;

    try {
      for (;;) {
        if (aborted) throw abortReason ?? new Error("Upload stream aborted");
        const { done: eof, value } = await reader.read();
        if (eof) break;
        if (!value || value.byteLength === 0) continue;
        observedBytes += value.byteLength;
        if (observedBytes > expectedBytes) {
          const err = new AppError(
            "PAYLOAD_TOO_LARGE",
            "Uploaded stream exceeded the declared file size.",
            { expected_bytes: expectedBytes, observed_bytes: observedBytes },
            undefined,
            "FILES_UPLOAD_SIZE_MISMATCH",
          );
          await reader.cancel(err).catch(() => {});
          await writer.abort(err).catch(() => {});
          throw err;
        }
        if (prefixLen < SNIFF_PREFIX_BYTES) {
          const copyLen = Math.min(SNIFF_PREFIX_BYTES - prefixLen, value.byteLength);
          prefixBuf.set(value.subarray(0, copyLen), prefixLen);
          prefixLen += copyLen;
        }
        hash.update(value);
        await writer.write(value);
      }

      if (aborted) throw abortReason ?? new Error("Upload stream aborted");

      if (observedBytes !== expectedBytes) {
        const err = new ValidationError(
          `Uploaded stream ended early (${observedBytes} of ${expectedBytes} bytes).`,
          { expected_bytes: expectedBytes, observed_bytes: observedBytes },
          "FILES_UPLOAD_SIZE_MISMATCH",
        );
        await writer.abort(err).catch(() => {});
        throw err;
      }

      await writer.close();
      return {
        observedBytes,
        sha256: hash.digest("hex"),
        prefix: prefixBuf.subarray(0, prefixLen),
      };
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      await writer.abort(error).catch(() => {});
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
      try {
        writer.releaseLock();
      } catch {
        /* ignore */
      }
    }
  })();

  // Prevent unhandled rejections if the consumer rejects before `done` is awaited.
  done.catch(() => {});

  return { readable: pipe.readable, done, abort };
}

/** Installation-scoped object key generators. Never derive keys from filenames or user paths. */
export function managedPrefix(installationId: string): string {
  const safe = installationId.replace(/[^a-z0-9_-]/gi, "") || "local";
  return `talorys/${safe}/`;
}

export function originalObjectKey(installationId: string, fileId: string, versionId: string, attemptId: string): string {
  return `${managedPrefix(installationId)}originals/${fileId}/${versionId}/${attemptId}`;
}

export function derivedObjectKey(installationId: string, versionId: string, generation: number, artifactId: string): string {
  return `${managedPrefix(installationId)}derived/${versionId}/${generation}/${artifactId}`;
}

export function assertManagedKey(installationId: string, key: string): void {
  const prefix = managedPrefix(installationId);
  if (!key.startsWith(prefix) || key.includes("..") || key.includes("\\")) {
    throw new AppError("FORBIDDEN", "Object key is outside the managed installation prefix.");
  }
}
