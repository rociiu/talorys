import { EVENT_TOKEN_PREFIX, hmacSha256Hex, randomToken, timingSafeEqual } from "@talorys/shared";
import { AppError } from "../api/errors";

const encoder = new TextEncoder();
const BEARER_HEADER = /^Bearer (\S+)$/;
const GITHUB_SIG_HEADER = /^sha256=([0-9a-f]{64})$/i;
const MAX_TOKEN_LENGTH = 256;

export const EVENT_AUTH_FAILURE_WINDOW_MS = 15 * 60_000;
export const MAX_EVENT_AUTH_FAILURES_PER_CLIENT = 15;

/** Generates a 256-bit source-scoped bearer token (`tev_...`). */
export function generateEventBearerToken(): string {
  return EVENT_TOKEN_PREFIX + randomToken(32);
}

/** Generates a 256-bit webhook signing secret for GitHub sources. */
export function generateWebhookSigningSecret(): string {
  return randomToken(32);
}

/** Computes a source-bound keyed digest so a hash cannot be reused for another source or route. */
export async function hashEventToken(sessionSecret: string, sourceId: string, token: string): Promise<string> {
  return hmacSha256Hex(sessionSecret, `event-source-token:${sourceId}:${token}`);
}

/** Timing-safe verification of a bearer token against a stored keyed digest. */
export async function verifyEventBearerToken(
  sessionSecret: string | undefined,
  sourceId: string,
  expectedHash: string | null,
  authHeader: string | null | undefined,
): Promise<boolean> {
  if (!sessionSecret || sessionSecret.length < 32 || !expectedHash || !authHeader) return false;
  const raw = BEARER_HEADER.exec(authHeader)?.[1];
  if (!raw || raw.length > MAX_TOKEN_LENGTH || !raw.startsWith(EVENT_TOKEN_PREFIX)) return false;
  const actualHash = await hashEventToken(sessionSecret, sourceId, raw);
  return timingSafeEqual(encoder.encode(actualHash), encoder.encode(expectedHash));
}

/** Timing-safe verification of GitHub's `X-Hub-Signature-256` against the original raw request bytes. */
export async function verifyGithubSignature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | null | undefined,
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const match = GITHUB_SIG_HEADER.exec(signatureHeader.trim());
  if (!match) return false;
  const providedHex = match[1]!.toLowerCase();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, rawBody as Uint8Array<ArrayBuffer>);
  const expectedHex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(encoder.encode(expectedHex), encoder.encode(providedHex));
}

/**
 * In-memory per-client failed-auth throttle for webhook ingestion.
 * Auth failures never write unbounded rows to SQLite.
 */
export class EventAuthThrottler {
  private readonly failures = new Map<string, { start: number; count: number }>();

  assertAllowed(clientKey: string, nowMs = Date.now()): void {
    const entry = this.failures.get(clientKey);
    if (!entry) return;
    if (nowMs - entry.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
      this.failures.delete(clientKey);
      return;
    }
    if (entry.count >= MAX_EVENT_AUTH_FAILURES_PER_CLIENT) {
      const retryAfter = Math.max(1, Math.ceil((entry.start + EVENT_AUTH_FAILURE_WINDOW_MS - nowMs) / 1000));
      throw new AppError(
        "RATE_LIMITED",
        "Too many failed webhook authentication attempts. Please wait before trying again.",
        { retry_after: retryAfter },
        { "retry-after": String(retryAfter) },
      );
    }
  }

  recordFailure(clientKey: string, nowMs = Date.now()): boolean {
    if (this.failures.size > 1000) {
      for (const [k, v] of this.failures) {
        if (nowMs - v.start >= EVENT_AUTH_FAILURE_WINDOW_MS) this.failures.delete(k);
      }
    }
    const existing = this.failures.get(clientKey);
    if (!existing || nowMs - existing.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
      this.failures.set(clientKey, { start: nowMs, count: 1 });
      return true;
    }
    existing.count += 1;
    return false;
  }

  clear(): void {
    this.failures.clear();
  }
}
