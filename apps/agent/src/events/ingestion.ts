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
import type { EventActionExecutor } from "./actions";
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
import { isTerminalEventStatus } from "./state";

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
  executor: EventActionExecutor;
  classifier: EventClassifier;
  activity: ActivityLog;
  sessionSecret: string | undefined;
}

/**
 * Manages event sources, credentials, rate limits, deduplication, and webhook ingestion.
 * - Revalidates authoritative source state & `credential_revision` inside the synchronous
 *   commit transaction to eliminate TOCTOU races with rotation/disable/delete
 * - Treats GitHub `ping` as a rate-limited connection check without growing event storage
 * - Recovers missing dispatcher schedules on duplicate deliveries of unfinished events
 */
export class EventIngestionService {
  readonly authThrottler = new EventAuthThrottler();
  /** Per-source per-minute ingestion rate window (in-memory in the single DO). */
  private readonly sourceWindows = new Map<string, { start: number; count: number }>();
  /** Optional controllable hook for deterministic concurrency tests (runs after auth, before commit). */
  beforeAuthCommit?: (sourceId: string) => Promise<void> | void;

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

    return this.deps.db.transaction(() => {
      const updated = this.deps.sources.update(id, patch);

      // Disabling a source immediately cancels unprocessed events AND all unfinished/failed runs.
      if (patch.enabled === false && existing.enabled) {
        const cancelledEvents = this.deps.events.cancelUnprocessedForSource(id, "Event source was disabled by owner.");
        const cancelledRuns = this.deps.actionRuns.cancelUnfinishedForSource(id, "Event source was disabled by owner.");
        this.deps.executor.reconcileEventStatuses(cancelledRuns.eventIds);
        this.sourceWindows.delete(id);
        this.deps.activity.record(
          "event_source.disabled",
          `Disabled event source “${updated.name}”${cancelledEvents > 0 || cancelledRuns.count > 0 ? ` (cancelled ${cancelledEvents} event(s), ${cancelledRuns.count} action(s))` : ""}`,
        );
      } else if (updated.authorization_revision > existing.authorization_revision) {
        // Any source authorization change (allowed event types, AI permission, or re-enable)
        // invalidates unfinished/failed actions planned under earlier authorization revisions.
        const reason =
          patch.allowed_event_types !== undefined &&
          JSON.stringify(patch.allowed_event_types) !== JSON.stringify(existing.allowed_event_types)
            ? "Source allowed event types changed after this action was planned."
            : patch.ai_classification_enabled !== undefined &&
                patch.ai_classification_enabled !== existing.ai_classification_enabled
              ? "Source AI classification permission changed after this action was planned."
              : "Source authorization changed after this action was planned.";
        const cancelledRuns = this.deps.actionRuns.cancelUnfinishedForSource(id, reason, {
          belowAuthRevision: updated.authorization_revision,
        });
        this.deps.executor.reconcileEventStatuses(cancelledRuns.eventIds);
      }

      return updated;
    });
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
      bump_credential_revision: true,
    });
    this.deps.activity.record("event_source.credential_rotated", `Rotated credentials for event source “${source.name}”`);
    return { source, credential };
  }

  /**
   * Deletes an event source: revokes credentials immediately, disables associated rules,
   * cancels unprocessed events AND pending approvals, reconciles event statuses, and retains history.
   */
  deleteSource(id: string): { disabled_rules: number; cancelled_events: number; cancelled_approvals: number } {
    const existing = this.deps.sources.require(id);
    const result = this.deps.db.transaction(() => {
      const disabledRules = this.deps.rules.disableForSource(id);
      const cancelledEvents = this.deps.events.cancelUnprocessedForSource(id, "Event source was deleted by owner.");
      const cancelledRuns = this.deps.actionRuns.cancelUnfinishedForSource(id, "Event source was deleted by owner.");
      this.deps.executor.reconcileEventStatuses(cancelledRuns.eventIds);
      this.deps.sources.delete(id);
      return {
        disabled_rules: disabledRules,
        cancelled_events: cancelledEvents,
        cancelled_approvals: cancelledRuns.count,
      };
    });
    this.sourceWindows.delete(id);
    this.deps.activity.record("event_source.deleted", `Deleted event source “${existing.name}”`);
    return result;
  }

  /**
   * Side-effect-free connection verification: checks source configuration and credential storage
   * without persisting an event, running rules, or calling AI.
   */
  async verifySourceConnection(id: string): Promise<{ ok: boolean; status: EventSource["last_status"]; detail: string }> {
    const row = this.deps.sources.requireRow(id);
    if (row.enabled !== 1) {
      return { ok: false, status: row.last_status, detail: "Source is disabled." };
    }
    if (row.auth_type === "github_hmac") {
      if (!row.credential_encrypted) {
        return { ok: false, status: "error", detail: "No GitHub signing secret is configured. Rotate credentials to generate one." };
      }
      if (!this.deps.credentials.available) {
        return { ok: false, status: "error", detail: "EVENT_CREDENTIAL_KEY is not configured on this deployment." };
      }
      const secret = await this.deps.credentials.decrypt(row.id, row.credential_encrypted);
      if (!secret) {
        return { ok: false, status: "error", detail: "Stored GitHub signing secret could not be decrypted. Rotate credentials." };
      }
    } else if (!row.credential_hash) {
      return { ok: false, status: "error", detail: "No bearer token is configured. Rotate credentials to generate one." };
    }
    this.deps.sources.recordDelivery(row.id, "healthy", null);
    return { ok: true, status: "healthy", detail: "Source configuration and credentials are ready to receive webhooks." };
  }

  /**
   * Sends an explicit owner-initiated live test event through the rule pipeline.
   * Respects the same per-source rate limit, global daily cap, pending queue cap, and enabled
   * source check as external webhook deliveries.
   */
  async sendTestEvent(id: string): Promise<{ event: TalorysEvent }> {
    const row = this.deps.sources.requireRow(id);
    if (row.enabled !== 1) {
      throw new ValidationError("Enable this event source before sending a test event.");
    }
    const source = this.deps.sources.require(id);
    const sample = buildSampleEventForSource(source);
    const day = UsageService.day();

    const { event } = this.deps.db.transaction(() => {
      const current = this.deps.sources.requireRow(id);
      if (current.enabled !== 1) {
        throw new ValidationError("Enable this event source before sending a test event.");
      }
      this.assertSourceRateLimit(current);
      this.assertGlobalAndQueueLimits(current.id, day);

      const inserted = this.deps.events.insertOrDedupe({
        source_id: current.id,
        source_name: current.name,
        source_type: current.source_type,
        event_type: sample.event_type,
        external_id: `test-${crypto.randomUUID()}`,
        title: sample.title,
        description: sample.description,
        payload: sample.payload,
        occurred_at: now(),
        source_auth_revision: current.authorization_revision,
        is_test: true,
        retention_days: current.retention_days,
      });

      this.deps.db.run(
        `INSERT INTO tal_event_daily_counts (day, accepted_events) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET accepted_events = accepted_events + 1`,
        day,
      );
      this.deps.sources.recordDelivery(current.id, "healthy", null, inserted.event.received_at);
      return inserted;
    });

    await this.reconcileScheduleForEvent(event.id);
    return { event: this.deps.events.require(event.id) };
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
   * Re-reads authoritative source state and `credential_revision` inside the synchronous commit
   * transaction so in-flight requests cannot bypass concurrent rotation, disabling, or deletion.
   */
  async ingestWebhook(sourceId: string, request: Request, clientKey: string): Promise<EventIngestResponse> {
    // 1. Auth-failure throttling per client IP before any credential work.
    this.authThrottler.assertAllowed(clientKey);

    // 2. Snapshot source without disclosing whether sourceId exists on failure.
    const initialRow = this.deps.sources.getRow(sourceId);
    if (!initialRow) {
      this.recordAuthFailure(clientKey);
      throw new AppError("UNAUTHORIZED", UNAUTHORIZED_MSG);
    }

    // 3. Enforce raw body size limit BEFORE parsing or verifying HMAC.
    const maxBytes =
      initialRow.source_type === "github" ? EVENT_LIMITS.maxBodyBytesGithub : EVENT_LIMITS.maxBodyBytesGeneric;
    const rawBytes = await readRawBodyLimited(request, maxBytes);

    // 4. Verify source-specific credentials BEFORE parsing JSON.
    const authenticated = await this.authenticateRequest(initialRow, rawBytes, request);
    if (!authenticated) {
      this.recordAuthFailure(clientKey);
      throw new AppError("UNAUTHORIZED", UNAUTHORIZED_MSG);
    }

    // Optional concurrency test hook (simulates rotation/disable/delete completing mid-flight).
    if (this.beforeAuthCommit) {
      await this.beforeAuthCommit(sourceId);
    }

    // 5. Normalize & validate payload with the source-specific adapter.
    let normalized: NormalizedIncomingEvent;
    try {
      normalized =
        initialRow.source_type === "github"
          ? normalizeGithubWebhook(rawBytes, request)
          : normalizeGenericWebhook(rawBytes, request);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ValidationError("Malformed event payload.");
    }

    // 6. GitHub ping: connection verification only (rate-limited, never grows tal_events).
    if (normalized.ping) {
      this.deps.db.transaction(() => {
        const current = this.assertAuthoritativeSourceForCommit(sourceId, initialRow.credential_revision);
        this.assertSourceRateLimit(current);
        this.deps.sources.recordDelivery(current.id, "healthy", null, now());
      });
      this.deps.dispatcher.maybeRunRetention();
      return {
        accepted: true,
        event_id: "",
        status: "ignored",
        duplicate: false,
        ping: true,
      };
    }

    // 7. Authoritative synchronous commit: re-check source existence, credential_revision,
    //    enabled state, allowed_event_types, dedup (live + tombstones), rate limits, and caps.
    const day = UsageService.day();
    const commitOutcome = this.deps.db.transaction(():
      | { kind: "inserted"; event: TalorysEvent }
      | { kind: "duplicate_live"; event: TalorysEvent }
      | { kind: "duplicate_tombstone"; eventId: string } => {
      const current = this.assertAuthoritativeSourceForCommit(sourceId, initialRow.credential_revision);

      const allowedTypes = parseAllowedEventTypes(current.allowed_event_types);
      if (!isEventTypeAllowed(normalized.event_type, allowedTypes)) {
        throw new AppError("FORBIDDEN", `Event type "${normalized.event_type}" is not permitted for this source.`);
      }

      // Check existing live row first (duplicate deliveries must not burn rate limits or queue caps).
      const existing = this.deps.events.findByExternalId(current.id, normalized.external_id);
      if (existing) {
        return { kind: "duplicate_live", event: this.deps.events.require(existing.id) };
      }

      // Check bounded deduplication tombstones (prevents immediate replay after manual history deletion).
      const dedup = this.deps.events.findActiveDedup(current.id, normalized.external_id);
      if (dedup) {
        return { kind: "duplicate_tombstone", eventId: dedup.event_id };
      }

      this.assertSourceRateLimit(current);
      this.assertGlobalAndQueueLimits(current.id, day);

      const inserted = this.deps.events.insertOrDedupe({
        source_id: current.id,
        source_name: current.name,
        source_type: current.source_type,
        event_type: normalized.event_type,
        external_id: normalized.external_id,
        title: normalized.title,
        description: normalized.description,
        payload: normalized.payload,
        occurred_at: normalized.occurred_at,
        source_auth_revision: current.authorization_revision,
        retention_days: current.retention_days,
      });

      if (inserted.duplicate) {
        return { kind: "duplicate_live", event: inserted.event };
      }

      this.deps.db.run(
        `INSERT INTO tal_event_daily_counts (day, accepted_events) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET accepted_events = accepted_events + 1`,
        day,
      );
      this.deps.sources.recordDelivery(current.id, "healthy", null, inserted.event.received_at);
      return { kind: "inserted", event: inserted.event };
    });

    if (commitOutcome.kind === "duplicate_tombstone") {
      return {
        accepted: true,
        event_id: commitOutcome.eventId,
        status: "completed",
        duplicate: true,
      };
    }

    if (commitOutcome.kind === "duplicate_live") {
      const ev = commitOutcome.event;
      // Treat persisted scheduling_state as metadata only: for any non-terminal event that requires
      // dispatcher execution, reconcile actual SDK schedule availability (recovering missing alarms
      // even when marked 'scheduled' while preserving retry backoff and existing earlier alarms).
      if (!isTerminalEventStatus(ev.status) && ev.status !== "awaiting_approval") {
        await this.reconcileScheduleForEvent(ev.id);
      }
      return {
        accepted: true,
        event_id: ev.id,
        status: ev.status,
        duplicate: true,
      };
    }

    // 8. Newly persisted event: arm coalesced dispatcher; if scheduling fails, report retryable 503
    //    while keeping the event safely persisted (duplicate retry will recover scheduling!).
    await this.reconcileScheduleForEvent(commitOutcome.event.id);
    this.deps.dispatcher.maybeRunRetention();

    return {
      accepted: true,
      event_id: commitOutcome.event.id,
      status: commitOutcome.event.status,
      duplicate: false,
    };
  }

  /**
   * Re-reads authoritative source inside the commit transaction, rejecting stale credential
   * revisions (rotated mid-flight), deleted sources, or disabled sources.
   */
  private assertAuthoritativeSourceForCommit(sourceId: string, authenticatedCredRev: number): EventSourceRow {
    const current = this.deps.sources.getRow(sourceId);
    if (!current || current.credential_revision !== authenticatedCredRev) {
      throw new AppError("UNAUTHORIZED", UNAUTHORIZED_MSG);
    }
    if (current.enabled !== 1) {
      throw new AppError("FORBIDDEN", "This event source is currently disabled.");
    }
    return current;
  }

  /**
   * Reconciles the single authoritative coalesced dispatcher schedule against actual SDK alarms
   * via `EventDispatcher.reconcileScheduling()` (respecting retry backoff and existing alarms).
   * On failure, persists `last_schedule_error` and throws retryable 503 so clients never receive
   * a false confirmation while the event remains durably persisted.
   */
  private async reconcileScheduleForEvent(eventId: string): Promise<void> {
    try {
      await this.deps.dispatcher.reconcileScheduling();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.deps.events.markScheduleFailed(eventId, msg);
      throw new AppError(
        "SERVICE_UNAVAILABLE",
        "Event was persisted, but background scheduling failed temporarily. Retry with the same external_id.",
        { event_id: eventId, persisted: true, scheduled: false },
        { "retry-after": "5" },
      );
    }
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

  private assertGlobalAndQueueLimits(sourceId: string, day: string): void {
    const acceptedToday =
      this.deps.db.one<{ n: number }>(`SELECT accepted_events AS n FROM tal_event_daily_counts WHERE day = ?`, day)?.n ?? 0;
    if (acceptedToday >= EVENT_LIMITS.maxEventsPerDayGlobal) {
      this.deps.sources.recordDelivery(sourceId, "rate_limited", "Global daily event ingestion limit reached.");
      throw new AppError(
        "RATE_LIMITED",
        `Daily global event limit (${EVENT_LIMITS.maxEventsPerDayGlobal}) reached.`,
        { limit: EVENT_LIMITS.maxEventsPerDayGlobal },
        { "retry-after": "3600" },
      );
    }

    const pendingCount = this.deps.events.countPending();
    if (pendingCount >= EVENT_LIMITS.maxPendingEvents) {
      this.deps.sources.recordDelivery(sourceId, "rate_limited", "Pending event queue is full.");
      throw new AppError(
        "RATE_LIMITED",
        `Pending event queue limit (${EVENT_LIMITS.maxPendingEvents}) reached. Try again shortly.`,
        { max_pending: EVENT_LIMITS.maxPendingEvents },
        { "retry-after": "60" },
      );
    }
  }

  private recordAuthFailure(clientKey: string): void {
    const { shouldLogActivity, flushDbDelta } = this.authThrottler.recordFailure(clientKey);
    if (flushDbDelta > 0) {
      const day = UsageService.day();
      this.deps.db.run(
        `INSERT INTO tal_event_daily_counts (day, auth_failures) VALUES (?, ?)
         ON CONFLICT(day) DO UPDATE SET auth_failures = auth_failures + excluded.auth_failures`,
        day,
        flushDbDelta,
      );
    }
    if (shouldLogActivity) {
      this.deps.activity.record("event.auth_failed", `Rejected webhook delivery from client ${clientKey}`);
    }
  }

  // ---------- Overview & Stats ----------

  stats(): EventStatsOverview {
    this.deps.executor.expireStaleApprovalsAndReconcile();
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
      partially_failed_count: this.deps.events.countByStatus("partially_failed"),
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
