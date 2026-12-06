import type { TalorysEvent } from "@talorys/shared";
import { stripUnsafeControlChars } from "./normalization";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;
const MAX_PATH_DEPTH = 10;

export type EventTemplateContext = Pick<
  TalorysEvent,
  "id" | "source_id" | "source_name" | "source_type" | "event_type" | "external_id" | "title" | "description" | "occurred_at" | "received_at" | "payload" | "ai_classification"
>;

const ALLOWED_ROOT_FIELDS = new Set([
  "id",
  "source_id",
  "source_name",
  "source_type",
  "event_type",
  "external_id",
  "title",
  "description",
  "occurred_at",
  "received_at",
  "payload",
  "ai",
]);

/**
 * Resolves an explicitly permitted field path against a normalized event without
 * ever traversing prototype chains or exposing internal/unrelated state.
 */
export function resolveEventField(event: EventTemplateContext, rawPath: string): unknown {
  const path = rawPath.trim();
  if (!path || path.length > 120) return undefined;
  const segments = path.split(".");
  if (segments.length === 0 || segments.length > MAX_PATH_DEPTH) return undefined;

  const root = segments[0]!;
  if (!ALLOWED_ROOT_FIELDS.has(root)) return undefined;
  for (const seg of segments) {
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) return undefined;
  }

  let current: unknown;
  switch (root) {
    case "id":
      current = event.id;
      break;
    case "source_id":
      current = event.source_id;
      break;
    case "source_name":
      current = event.source_name;
      break;
    case "source_type":
      current = event.source_type;
      break;
    case "event_type":
      current = event.event_type;
      break;
    case "external_id":
      current = event.external_id;
      break;
    case "title":
      current = event.title;
      break;
    case "description":
      current = event.description;
      break;
    case "occurred_at":
      current = event.occurred_at ?? "";
      break;
    case "received_at":
      current = event.received_at;
      break;
    case "payload":
      current = event.payload;
      break;
    case "ai":
      current = event.ai_classification ?? undefined;
      break;
  }

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, seg)) return undefined;
      current = record[seg];
    }
  }
  return current;
}

/**
 * Renders a simple `{{field}}` template string against a normalized event.
 * - Only substitutes strings, numbers, and booleans
 * - Missing or object values render predictably as empty strings
 * - Never evaluates expressions or code
 * - Enforces a hard maximum output length
 */
export function renderEventTemplate(template: string, event: EventTemplateContext, maxLength: number): string {
  const rendered = template.replace(PLACEHOLDER_RE, (_match, path: string) => {
    const value = resolveEventField(event, path);
    if (typeof value === "string") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    return "";
  });
  return stripUnsafeControlChars(rendered).slice(0, maxLength);
}
