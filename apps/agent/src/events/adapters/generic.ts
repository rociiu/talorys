import { eventIngestPayloadSchema } from "@talorys/shared";
import { ValidationError } from "../../api/errors";
import { normalizeTimestamp, parseJsonBytes, sanitizeEventPayload, stripUnsafeControlChars } from "../normalization";

export interface NormalizedIncomingEvent {
  event_type: string;
  external_id: string;
  title: string;
  description: string;
  occurred_at: string | null;
  payload: Record<string, unknown>;
  /** True for non-actionable handshake pings (e.g. GitHub ping). */
  ping?: boolean;
}

/**
 * Normalizes an authenticated generic JSON webhook payload (used by Generic,
 * Home Assistant, iOS Shortcuts, and Custom Application sources).
 */
export function normalizeGenericWebhook(rawBytes: Uint8Array, request: Request): NormalizedIncomingEvent {
  const raw = parseJsonBytes(rawBytes);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Request body must be a JSON object.");
  }
  // Allow external_id to be supplied via Idempotency-Key header if omitted in JSON body.
  const obj = raw as Record<string, unknown>;
  const headerKey = request.headers.get("idempotency-key")?.trim();
  const candidate =
    obj.external_id === undefined && headerKey
      ? { ...obj, external_id: headerKey }
      : obj;

  const parsed = eventIngestPayloadSchema.safeParse(candidate);
  if (!parsed.success) throw ValidationError.fromZod(parsed.error);

  const data = parsed.data;
  const occurredAt = normalizeTimestamp(data.occurred_at);
  const payload = sanitizeEventPayload(data.payload);

  return {
    event_type: data.type,
    external_id: stripUnsafeControlChars(data.external_id),
    title: stripUnsafeControlChars(data.title),
    description: stripUnsafeControlChars(data.description),
    occurred_at: occurredAt,
    payload,
  };
}
