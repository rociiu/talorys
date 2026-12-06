import { EVENT_TOKEN_PREFIX, hmacSha256Hex, randomToken, timingSafeEqual } from "@talorys/shared";
import { AppError } from "../api/errors";

const encoder = new TextEncoder();
const BEARER_HEADER = /^Bearer (\S+)$/;
const GITHUB_SIG_HEADER = /^sha256=([0-9a-f]{64})$/i;
const MAX_TOKEN_LENGTH = 256;

export const EVENT_AUTH_FAILURE_WINDOW_MS = 15 * 60_000;
export const MAX_EVENT_AUTH_FAILURES_PER_CLIENT = 15;
/** Hard upper bound on distinct client keys tracked in memory (prevents OOM from spoofed/distributed IPs). */
export const MAX_TRACKED_AUTH_CLIENTS = 256;
/** Bounded global overflow threshold when the client map is saturated; avoids evicting active throttled clients. */
export const MAX_AUTH_OVERFLOW_FAILURES = 100;
/** Maximum auth-failure activity rows recorded per 15-minute window across all clients. */
export const MAX_AUTH_ACTIVITY_LOGS_PER_WINDOW = 5;
const MAX_CLEANUP_SCAN = 32;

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
 * Hard-bounded in-memory failed-authentication throttler for webhook ingestion.
 * - Strict capacity cap (`MAX_TRACKED_AUTH_CLIENTS`) with bounded cleanup per request
 * - Never evicts active throttled clients to make room for unseen attackers; instead spills
 *   into a bounded global overflow bucket so flooding unique IPs cannot reset another client's counter
 * - Coalesces activity log writes and buffers daily counter flushes so auth floods never amplify SQLite writes
 */
export class EventAuthThrottler {
  private readonly failures = new Map<string, { start: number; count: number }>();
  private overflow = { start: 0, count: 0 };
  private activityWindow = { start: 0, count: 0 };
  private pendingDbCount = 0;
  private lastDbFlushAt = 0;

  get trackedClientCount(): number {
    return this.failures.size;
  }

  /**
   * Throws `RATE_LIMITED` if this client is individually throttled, OR if the map is saturated
   * and this unknown client is blocked by the global overflow saturation guard.
   */
  assertAllowed(clientKey: string, nowMs = Date.now()): void {
    const entry = this.failures.get(clientKey);
    if (entry) {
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
      return;
    }

    // For an unseen client when the tracker is saturated, enforce the overflow bucket.
    if (this.failures.size >= MAX_TRACKED_AUTH_CLIENTS && this.overflow.count >= MAX_AUTH_OVERFLOW_FAILURES) {
      if (nowMs - this.overflow.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
        this.overflow = { start: nowMs, count: 0 };
        return;
      }
      const retryAfter = Math.max(1, Math.ceil((this.overflow.start + EVENT_AUTH_FAILURE_WINDOW_MS - nowMs) / 1000));
      throw new AppError(
        "RATE_LIMITED",
        "Too many failed webhook authentication attempts. Please wait before trying again.",
        { retry_after: retryAfter },
        { "retry-after": String(retryAfter) },
      );
    }
  }

  /**
   * Records one failed authentication attempt. Returns `{ shouldLogActivity, flushDbDelta }` so
   * callers keep activity logs and SQLite daily counter writes strictly bounded.
   */
  recordFailure(
    clientKey: string,
    nowMs = Date.now(),
  ): { shouldLogActivity: boolean; flushDbDelta: number } {
    this.pruneBounded(nowMs);
    this.pendingDbCount += 1;

    let firstForClient = false;
    const existing = this.failures.get(clientKey);
    if (existing) {
      if (nowMs - existing.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
        this.failures.set(clientKey, { start: nowMs, count: 1 });
        firstForClient = true;
      } else {
        existing.count += 1;
      }
    } else if (this.failures.size < MAX_TRACKED_AUTH_CLIENTS) {
      this.failures.set(clientKey, { start: nowMs, count: 1 });
      firstForClient = true;
    } else {
      // Map is full with non-expired entries: never evict active throttled clients.
      if (this.overflow.start === 0 || nowMs - this.overflow.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
        this.overflow = { start: nowMs, count: 1 };
        firstForClient = true;
      } else {
        this.overflow.count += 1;
      }
    }

    let shouldLogActivity = false;
    if (firstForClient) {
      if (this.activityWindow.start === 0 || nowMs - this.activityWindow.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
        this.activityWindow = { start: nowMs, count: 1 };
        shouldLogActivity = true;
      } else if (this.activityWindow.count < MAX_AUTH_ACTIVITY_LOGS_PER_WINDOW) {
        this.activityWindow.count += 1;
        shouldLogActivity = true;
      }
    }

    let flushDbDelta = 0;
    if (this.pendingDbCount >= 25 || this.lastDbFlushAt === 0 || nowMs - this.lastDbFlushAt >= 30_000) {
      flushDbDelta = this.pendingDbCount;
      this.pendingDbCount = 0;
      this.lastDbFlushAt = nowMs;
    }

    return { shouldLogActivity, flushDbDelta };
  }

  /** Scans at most `MAX_CLEANUP_SCAN` oldest entries to remove expired records in O(1) bounded work. */
  private pruneBounded(nowMs: number): void {
    let scanned = 0;
    for (const [key, entry] of this.failures) {
      if (scanned >= MAX_CLEANUP_SCAN) break;
      scanned++;
      if (nowMs - entry.start >= EVENT_AUTH_FAILURE_WINDOW_MS) {
        this.failures.delete(key);
      }
    }
  }

  clear(): void {
    this.failures.clear();
    this.overflow = { start: 0, count: 0 };
    this.activityWindow = { start: 0, count: 0 };
    this.pendingDbCount = 0;
    this.lastDbFlushAt = 0;
  }
}
