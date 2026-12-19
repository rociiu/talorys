import {
  EVENT_LIMITS,
  type EventAuthType,
  type EventSource,
  type EventSourceType,
  eventSourceCreateSchema,
  eventSourceRotateSchema,
  eventSourceUpdateSchema,
} from "@talorys/shared";
import type { z } from "zod";
import { AppError, ValidationError } from "../api/errors";
import { newId } from "../db/database";
import {
  generateEventBearerToken,
  generateWebhookSigningSecret,
  hashEventToken,
} from "./authentication";
import type { EventIngestionDeps } from "./ingestion";

/** Owner operations, independent of request authentication and ingestion. */
export class SourceManagement {
  constructor(
    private readonly deps: Pick<EventIngestionDeps, "sources" | "events" | "rules" | "actionRuns" | "credentials" | "executor" | "db" | "activity" | "sessionSecret">,
    private readonly clearRateWindow: (id: string) => void,
  ) {}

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
        this.clearRateWindow(id);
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
    this.clearRateWindow(id);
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
}
