import {
  EVENT_LIMITS,
  type EventAuthType,
  type EventIngestResponse,
  type EventSource,
  type EventSourceType,
  type EventStatsOverview,
  type TalorysEvent,
  eventSourceCreateSchema,
  eventSourceRotateSchema,
  eventSourceUpdateSchema,
} from "@talorys/shared";
import type { z } from "zod";
import { AppError, ValidationError } from "../api/errors";
import { type Database, newId, now } from "../db/database";
import type { EventActionRunRepository } from "../db/repositories/event-action-runs";
import type { EventRuleRepository } from "../db/repositories/event-rules";
import type { EventSourceRepository, EventSourceRow } from "../db/repositories/event-sources";
import type { EventRepository } from "../db/repositories/events";
import { type ActivityLog, UsageService } from "../services/usage";
import { normalizeGenericWebhook, type NormalizedIncomingEvent } from "./adapters/generic";
import { normalizeGithubWebhook } from "./adapters/github";
import {
  EventAuthThrottler,
  generateEventBearerToken,
  generateWebhookSigningSecret,
  hashEventToken,
  verifyEventBearerToken,
  verifyGithubSignature,
} from "./authentication";
import type { EventClassifier } from "./classifier";
import type { EventCredentials } from "./credentials";
import type { EventDispatcher } from "./dispatcher";
import { isEventTypeAllowed, readRawBodyLimited } from "./normalization";

const SOURCE_RATE_WINDOW_MS = 60_000;
const UNAUTHORIZED_MSG = "Invalid or unauthorized event credentials.";

export interface EventIngestionDeps {
  db: Database;
  sources: EventSourceRepository;
  events: EventRepository;
  rules: EventRuleRepository;
  actionRuns: EventActionRunRepository;
  credentials: EventCredentials;
  dispatcher: EventDispatcher;
  classifier: EventClassifier;
  activity: ActivityLog;
  sessionSecret: string | undefined;
}

/**
 * Manages event sources, credentials, rate limits, deduplication, and webhook ingestion.
 */
export class EventIngestionService {
  private readonly authThrottler = new EventAuthThrottler();
  /** Per-source per-minute ingestion rate window (in-memory in the single DO). */
  private readonly sourceWindows = new Map<string, { start: number; count: number }>();

  constructor(private readonly deps: EventIngestionDeps) {}

  private requireSessionSecret(): string {
    if (!this.deps.sessionSecret || this.deps.sessionSecret.length < 32) {
      throw new AppError(
        "NOT_CONFIGURED",
        "SESSION_SECRET must be configured (at least 32 characters) before creating event sources.",
      );
    }
    return this.deps.sessionSecret;
  }

  private authTypeFor(sourceType: EventSourceType): EventAuthType {
    return sourceType === "github" ? "github_hmac" : "bearer";
  }

  // ---------- Source Management (Owner-only) ----------

  listSources(): EventSource[] {
    return this.deps.sources.list();
  }

  getSource(id: string): EventSource {
    return this.deps.sources.require(id);
  }

  async createSource(
    raw: z.input<typeof eventSourceCreateSchema>,
  ): Promise<{ source: EventSource; credential: string }> {
    const parsed = eventSourceCreateSchema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZod(parsed.error);
    const input = parsed.data;

    if (input.enabled && this.deps.sources.countActive() >= EVENT_LIMITS.maxSources) {
      throw new AppError("FORBIDDEN", `You can have at most ${EVENT_LIMITS.maxSources} active event sources.`);
    }
    if (this.deps.sources.count() >= EVENT_LIMITS.maxSources * 2) {
      throw new AppError("FORBIDDEN", `Maximum total event sources reached. Delete unused sources first.`);
    }

    const id = newId();
    const authType = this.authTypeFor(input.source_type);
    const { credential, credentialHash, credentialEncrypted, credentialHint } = await this.mintCredential(
      id,
      authType,
      input.webhook_secret,
    );

    const source = this.deps.sources.create({
      id,
      name: input.name,
      source_type: input.source_type,
      description: input.description,
      enabled: input.enabled,
      auth_type: authType,
      credential_hash: credentialHash,
      credential_encrypted: credentialEncrypted,
      credential_hint: credentialHint,
      allowed_event_types: input.allowed_event_types,
      rate_limit_per_min: input.rate_limit_per_min,
      retention_days: input.retention_days,
      ai_classification_enabled: input.ai_classification_enabled,
    });
    this.deps.activity.record("event_source.created", `Created event source “${source.name}” (${source.source_type})`);
    return { source, credential };
  }

  updateSource(id: string, raw: z.input<typeof eventSourceUpdateSchema>): EventSource {
    const parsed = eventSourceUpdateSchema.safeParse(raw);
    if (!parsed.success) throw ValidationError.fromZod(parsed.error);
    const patch = parsed.data;
    const existing = this.deps.sources.require(id);

    if (patch.enabled === true && !existing.enabled) {
      if (!existing.has_credential) {
        throw new ValidationError("Rotate or generate credentials for this source before enabling it.");
      }
      if (this.deps.sources.countActive() >= EVENT_LIMITS.maxSources) {
        throw new AppError("FORBIDDEN", `You can have at most ${EVENT_LIMITS.maxSources} active event sources.`);
      }
    }

    const updated = this.deps.sources.update(id, patch);

    // Disabling a source immediately prevents its pending events from executing actions.
    if (patch.enabled === false && existing.enabled) {
      const cancelled = this.deps.events.cancelUnprocessedForSource(id, "Event source was disabled by owner.");
      this.deps.actionRuns.cancelPendingForSource(id, "Event source was disabled by owner.");
      this.sourceWindows.delete(id);
      this.deps.activity.record(
        "event_source.disabled",
        `Disabled event source “${updated.name}”${cancelled > 0 ? ` (cancelled ${cancelled} pending event(s))` : ""}`,
      );
    }

    return updated;
  }

  async rotateCredential(
    id: string,
    raw?: z.input<typeof eventSourceRotateSchema>,
  ): Promise<{ source: EventSource; credential: string }> {
    const parsed = eventSourceRotateSchema.safeParse(raw ?? {});
    if (!parsed.success) throw ValidationError.fromZod(parsed.error);
    const row = this.deps.sources.requireRow(id);
    const { credential, credentialHash, credentialEncrypted, credentialHint } = await this.mintCredential(
      row.id,
      row.auth_type,
      parsed.data.webhook_secret,
    );
    const source = this.deps.sources.update(row.id, {
      credential_hash: credentialHash,
      credential_encrypted: credentialEncrypted,
      credential_hint: credentialHint,
    });
    this.deps.activity.record("event_source.credential_rotated", `Rotated credentials for event source “${source.name}”`);
    return { source, credential };
  }

  /**
   * Deletes an event source: revokes credentials immediately, disables associated rules,
   * cancels unprocessed events, and retains historical events for inspection.
   */
  deleteSource(id: string): { disabled_rules: number; cancelled_events: number } {
    const existing = this.deps.sources.require(id);
    const result = this.deps.db.transaction(() => {
      const disabledRules = this.deps.rules.disableForSource(id);
      const cancelledEvents = this.deps.events.cancelUnprocessedForSource(id, "Event source was deleted by owner.");
      this.deps.actionRuns.cancelPendingForSource(id, "Event source was deleted by owner.");
      this.deps.sources.delete(id);
      return { disabled_rules: disabledRules, cancelled_events: cancelledEvents };
    });
    this.sourceWindows.delete(id);
    this.deps.activity.record("event_source.deleted", `Deleted event source “${existing.name}”`);
    return result;
  }

  /** Sends a safe owner-initiated test event for a source and schedules processing. */
  async sendTestEvent(id: string): Promise<{ event: TalorysEvent }> {
    const source = this.deps.sources.require(id);
    if (!source.enabled) {
      throw new ValidationError("Enable this event source before sending a test event.");
    }
    const sample = buildSampleEventForSource(source);
    const { event } = this.deps.events.insertOrDedupe({
      source_id: source.id,
      source_name: source.name,
      source_type: source.source_type,
      event_type: sample.event_type,
      external_id: `test-${crypto.randomUUID()}`,
      title: sample.title,
      description: sample.description,
      payload: sample.payload,
      occurred_at: now(),
      is_test: true,
    });
    this.deps.sources.recordDelivery(source.id, "healthy", null, event.received_at);
    await this.deps.dispatcher.ensureScheduled(new Date(Date.now() + 200));
    return { event };
  }

  private async mintCredential(
    sourceId: string,
    authType: EventAuthType,
    customSecret?: string,
  ): Promise<{
    credential: string;
    credentialHash: string | null;
    credentialEncrypted: string | null;
    credentialHint: string;
  }> {
    if (authType === "github_hmac") {
      this.deps.credentials.assertAvailable();
      const secret = customSecret?.trim() || generateWebhookSigningSecret();
      const encrypted = await this.deps.credentials.encrypt(sourceId, secret);
      return {
        credential: secret,
        credentialHash: null,
        credentialEncrypted: encrypted,
        credentialHint: secret.slice(-4),
      };
    }
    const sessionSecret = this.requireSessionSecret();
    const token = generateEventBearerToken();
    const hash = await hashEventToken(sessionSecret, sourceId, token);
    return {
      credential: token,
      credentialHash: hash,
      credentialEncrypted: null,
      credentialHint: token.slice(-4),
    };
  }

  // ---------- Webhook Ingestion Endpoint ----------

  /**
   * Authenticates, validates, rate-limits, deduplicates, persists, and schedules an incoming webhook.
   * Never waits for AI inference or slow rule execution before returning HTTP 202.
   */
  async ingestWebhook(sourceId: string, request: Request, clientKey: string): Promise<EventIngestResponse> {
    // 1. Auth-failure throttling per client IP before any credential work.
    this.authThrottler.assertAllowed(clientKey);

    // 2. Look up source without disclosing whether sourceId exists on failure.
    const row = this.deps.sources.getRow(sourceId);
    if (!row) {
      this.recordAuthFailure(clientKey);
      throw new AppError("UNAUTHORIZED", UNAUTHORIZED_MSG);
    }

    // 3. Enforce raw body size limit BEFORE parsing or verifying HMAC.
    const maxBytes =
      row.source_type === "github" ? EVENT_LIMITS.maxBodyBytesGithub : EVENT_LIMITS.maxBodyBytesGeneric;
    const rawBytes = await readRawBodyLimited(request, maxBytes);

    // 4. Verify source-specific credentials BEFORE parsing JSON.
    const authenticated = await this.authenticateRequest(row, rawBytes, request);
    if (!authenticated) {
      this.recordAuthFailure(clientKey);
      throw new AppError("UNAUTHORIZED", UNAUTHORIZED_MSG);
    }

    // 5. Reject disabled sources immediately (only after caller proved credential ownership).
    if (row.enabled !== 1) {
      throw new AppError("FORBIDDEN", "This event source is currently disabled.");
    }

    // 6. Normalize & validate payload with the source-specific adapter.
    let normalized: NormalizedIncomingEvent;
    try {
      normalized =
        row.source_type === "github"
          ? normalizeGithubWebhook(rawBytes, request)
          : normalizeGenericWebhook(rawBytes, request);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ValidationError("Malformed event payload.");
    }

    // 7. Handle GitHub ping events cleanly without firing rules, tasks, or notifications.
    if (normalized.ping) {
      const { event, duplicate } = this.deps.events.insertOrDedupe({
        source_id: row.id,
        source_name: row.name,
        source_type: row.source_type,
        event_type: normalized.event_type,
        external_id: normalized.external_id,
        title: normalized.title,
        description: normalized.description,
        payload: normalized.payload,
        occurred_at: normalized.occurred_at,
        status: "ignored",
      });
      this.deps.sources.recordDelivery(row.id, "healthy", null, event.received_at);
      return {
        accepted: true,
        event_id: event.id,
        status: event.status,
        duplicate,
        ping: true,
      };
    }

    // 8. Enforce source's allowed_event_types filter if configured.
    const allowedTypes = parseAllowedEventTypes(row.allowed_event_types);
    if (!isEventTypeAllowed(normalized.event_type, allowedTypes)) {
      throw new AppError("FORBIDDEN", `Event type "${normalized.event_type}" is not permitted for this source.`);
    }

    // 9. Fast duplicate check BEFORE consuming rate limits or pending queue capacity.
    const existing = this.deps.events.findByExternalId(row.id, normalized.external_id);
    if (existing) {
      return {
        accepted: true,
        event_id: existing.id,
        status: existing.status,
        duplicate: true,
      };
    }

    // 10. Per-source rate limit (events/min).
    this.assertSourceRateLimit(row);

    // 11. Global daily cap + pending queue ceiling + atomic insert/dedupe.
    const day = UsageService.day();
    const { event, duplicate } = this.deps.db.transaction(() => {
      // Re-check inside transaction for concurrent duplicate race safety.
      const raced = this.deps.events.findByExternalId(row.id, normalized.external_id);
      if (raced) {
        return { event: this.deps.events.require(raced.id), duplicate: true };
      }

      const acceptedToday =
        this.deps.db.one<{ n: number }>(`SELECT accepted_events AS n FROM tal_event_daily_counts WHERE day = ?`, day)?.n ?? 0;
      if (acceptedToday >= EVENT_LIMITS.maxEventsPerDayGlobal) {
        this.deps.sources.recordDelivery(row.id, "rate_limited", "Global daily event ingestion limit reached.");
        throw new AppError(
          "RATE_LIMITED",
          `Daily global event limit (${EVENT_LIMITS.maxEventsPerDayGlobal}) reached.`,
          { limit: EVENT_LIMITS.maxEventsPerDayGlobal },
          { "retry-after": "3600" },
        );
      }

      const pendingCount = this.deps.events.countPending();
      if (pendingCount >= EVENT_LIMITS.maxPendingEvents) {
        this.deps.sources.recordDelivery(row.id, "rate_limited", "Pending event queue is full.");
        throw new AppError(
          "RATE_LIMITED",
          `Pending event queue limit (${EVENT_LIMITS.maxPendingEvents}) reached. Try again shortly.`,
          { max_pending: EVENT_LIMITS.maxPendingEvents },
          { "retry-after": "60" },
        );
      }

      const inserted = this.deps.events.insertOrDedupe({
        source_id: row.id,
        source_name: row.name,
        source_type: row.source_type,
        event_type: normalized.event_type,
        external_id: normalized.external_id,
        title: normalized.title,
        description: normalized.description,
        payload: normalized.payload,
        occurred_at: normalized.occurred_at,
      });

      if (!inserted.duplicate) {
        this.deps.db.run(
          `INSERT INTO tal_event_daily_counts (day, accepted_events) VALUES (?, 1)
           ON CONFLICT(day) DO UPDATE SET accepted_events = accepted_events + 1`,
          day,
        );
        this.deps.sources.recordDelivery(row.id, "healthy", null, inserted.event.received_at);
      }
      return inserted;
    });

    // 12. Ensure coalesced dispatcher is scheduled BEFORE returning HTTP 202 so the event is never stranded.
    if (!duplicate) {
      await this.deps.dispatcher.ensureScheduled(new Date(Date.now() + 250));
    }

    return {
      accepted: true,
      event_id: event.id,
      status: event.status,
      duplicate,
    };
  }

  private async authenticateRequest(row: EventSourceRow, rawBytes: Uint8Array, request: Request): Promise<boolean> {
    if (row.auth_type === "github_hmac") {
      if (!row.credential_encrypted) return false;
      const secret = await this.deps.credentials.decrypt(row.id, row.credential_encrypted);
      if (!secret) return false;
      return verifyGithubSignature(secret, rawBytes, request.headers.get("x-hub-signature-256"));
    }
    return verifyEventBearerToken(
      this.deps.sessionSecret,
      row.id,
      row.credential_hash,
      request.headers.get("authorization"),
    );
  }

  private assertSourceRateLimit(row: EventSourceRow, nowMs = Date.now()): void {
    let win = this.sourceWindows.get(row.id);
    if (!win || nowMs - win.start >= SOURCE_RATE_WINDOW_MS) {
      win = { start: nowMs, count: 0 };
      this.sourceWindows.set(row.id, win);
    }
    if (++win.count <= row.rate_limit_per_min) return;
    const retryAfter = Math.max(1, Math.ceil((win.start + SOURCE_RATE_WINDOW_MS - nowMs) / 1000));
    this.deps.sources.recordDelivery(row.id, "rate_limited", "Per-source rate limit exceeded.");
    throw new AppError(
      "RATE_LIMITED",
      "Rate limit exceeded for this event source.",
      { retry_after: retryAfter },
      { "retry-after": String(retryAfter) },
    );
  }

  private recordAuthFailure(clientKey: string): void {
    const first = this.authThrottler.recordFailure(clientKey);
    // Bounded single-row-per-day counter; never creates unbounded rows on auth attacks.
    const day = UsageService.day();
    this.deps.db.run(
      `INSERT INTO tal_event_daily_counts (day, auth_failures) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET auth_failures = auth_failures + 1`,
      day,
    );
    if (first) {
      this.deps.activity.record("event.auth_failed", `Rejected webhook delivery from client ${clientKey}`);
    }
  }

  // ---------- Overview & Stats ----------

  stats(): EventStatsOverview {
    const day = UsageService.day();
    const row = this.deps.db.one<{ accepted_events: number; ai_classifications: number }>(
      `SELECT accepted_events, ai_classifications FROM tal_event_daily_counts WHERE day = ?`,
      day,
    );
    return {
      accepted_today: row?.accepted_events ?? 0,
      daily_limit: EVENT_LIMITS.maxEventsPerDayGlobal,
      pending_count: this.deps.events.countPending(),
      max_pending: EVENT_LIMITS.maxPendingEvents,
      failed_count: this.deps.events.countByStatus("failed"),
      awaiting_approval_count: this.deps.actionRuns.countAwaitingApproval(),
      ai_classifications_today: row?.ai_classifications ?? 0,
      ai_daily_limit: EVENT_LIMITS.maxAiClassificationsPerDay,
      github_credentials_available: this.deps.credentials.available,
    };
  }
}

function parseAllowedEventTypes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function buildSampleEventForSource(source: EventSource): {
  event_type: string;
  title: string;
  description: string;
  payload: Record<string, unknown>;
} {
  switch (source.source_type) {
    case "github":
      return {
        event_type: "pull_request.opened",
        title: "PR #125 opened: Improve memory recall",
        description: "Test pull request event generated from Talorys.",
        payload: {
          repository: "rociiu/talorys",
          number: 125,
          title: "Improve memory recall",
          author: "owner",
          url: "https://github.com/rociiu/talorys/pull/125",
          action: "opened",
        },
      };
    case "home_assistant":
      return {
        event_type: "home.garage_door_open",
        title: "Garage door is open",
        description: "Test Home Assistant alert generated from Talorys.",
        payload: {
          entity_id: "cover.garage_door",
          state: "open",
          area: "Garage",
        },
      };
    case "ios_shortcuts":
      return {
        event_type: "capture.idea",
        title: "Captured idea from iOS Shortcut",
        description: "Build a weekend reading list tracker.",
        payload: {
          category: "idea",
          device: "iPhone",
        },
      };
    default:
      return {
        event_type: "test.event",
        title: `Test event from ${source.name}`,
        description: "Safe test delivery sent from Talorys.",
        payload: {
          source: source.name,
          test: true,
        },
      };
  }
}
