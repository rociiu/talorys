import { EVENT_LIMITS } from "@talorys/shared";
import { AppError, ValidationError } from "../api/errors";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(password|passwd|pwd|secret|token|api[-_]?key|authorization|auth[-_]?header|cookie|set[-_]?cookie|private[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|signing[-_]?secret|webhook[-_]?secret|bearer|credential|ssn|credit[-_]?card|card[-_]?number|cvv)($|[_-])/i;

const encoder = new TextEncoder();

/**
 * Reads a request body as raw bytes, enforcing `maxBytes` while streaming so
 * chunked/unbounded bodies cannot allocate arbitrary memory. Never relies solely on Content-Length.
 */
export async function readRawBodyLimited(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AppError("VALIDATION_ERROR", `Request body exceeds maximum size of ${maxBytes} bytes.`);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError("VALIDATION_ERROR", `Request body exceeds maximum size of ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new ValidationError("Unable to read request body.");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Parses UTF-8 JSON safely with an explicit syntax error. */
export function parseJsonBytes(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) throw new ValidationError("Request body must be a JSON object.");
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Request body must be valid JSON.");
  }
}

/** Validates an ISO-8601 timestamp string and normalizes it to UTC ISO format, rejecting impossible calendar dates. */
export function normalizeTimestamp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Require strict YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM)
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(trimmed);
  if (!match) throw new ValidationError("occurred_at must be a valid ISO-8601 timestamp with timezone offset.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  // Verify calendar day is actually valid (reject e.g. 2026-02-30).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new ValidationError("occurred_at contains an invalid calendar date or time.");
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) throw new ValidationError("occurred_at is not a valid timestamp.");
  return new Date(parsed).toISOString();
}

/**
 * Recursively validates, sanitizes, and redacts an untrusted payload object:
 * - enforces maximum nesting depth, property counts, array lengths, and string lengths
 * - removes prototype-pollution keys (__proto__, constructor, prototype)
 * - redacts known sensitive field names
 * - enforces final serialized byte size limit
 */
export function sanitizeEventPayload(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Event payload must be a JSON object.");
  }
  const sanitized = sanitizeNode(raw, 1) as Record<string, unknown>;
  const bytes = encoder.encode(JSON.stringify(sanitized)).byteLength;
  if (bytes > EVENT_LIMITS.maxNormalizedPayloadBytes) {
    throw new ValidationError(
      `Normalized event payload exceeds maximum size of ${EVENT_LIMITS.maxNormalizedPayloadBytes} bytes.`,
    );
  }
  return sanitized;
}

function sanitizeNode(value: unknown, depth: number): unknown {
  if (depth > EVENT_LIMITS.maxPayloadDepth) {
    throw new ValidationError(`Event payload exceeds maximum nesting depth of ${EVENT_LIMITS.maxPayloadDepth}.`);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ValidationError("Event payload contains non-finite numbers.");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > EVENT_LIMITS.maxPayloadStringLength) {
      throw new ValidationError(`Event payload string exceeds maximum length of ${EVENT_LIMITS.maxPayloadStringLength} characters.`);
    }
    return stripUnsafeControlChars(value);
  }
  if (Array.isArray(value)) {
    if (value.length > EVENT_LIMITS.maxPayloadArrayLength) {
      throw new ValidationError(`Event payload array exceeds maximum length of ${EVENT_LIMITS.maxPayloadArrayLength}.`);
    }
    return value.map((item) => sanitizeNode(item, depth + 1));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > EVENT_LIMITS.maxPayloadKeysPerObject) {
      throw new ValidationError(`Event payload object exceeds maximum of ${EVENT_LIMITS.maxPayloadKeysPerObject} properties.`);
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, val] of entries) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (key.length > 128) throw new ValidationError("Event payload property name is too long.");
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeNode(val, depth + 1);
      }
    }
    // Convert null-prototype object to a clean plain object for JSON serialization.
    return { ...out };
  }
  return null;
}

/** Strips null bytes and non-printable control characters while preserving tabs and newlines. */
export function stripUnsafeControlChars(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally stripping unsafe ASCII control bytes
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/** Checks whether an event type matches a rule or allowlist pattern (`*`, exact, or `prefix.*`). */
export function matchesEventTypePattern(eventType: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1); // includes trailing dot
    return eventType.startsWith(prefix);
  }
  return eventType === pattern;
}

/** Checks whether an event type is allowed by a source's `allowed_event_types` list (empty list = allow all). */
export function isEventTypeAllowed(eventType: string, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  return allowed.some((pattern) => matchesEventTypePattern(eventType, pattern));
}
