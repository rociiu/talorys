import type { EventAuthType, EventSource, EventSourceStatus, EventSourceType } from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { NotFoundError } from "../../api/errors";

export interface EventSourceRow {
  id: string;
  name: string;
  source_type: EventSourceType;
  description: string;
  enabled: number;
  auth_type: EventAuthType;
  credential_hash: string | null;
  credential_encrypted: string | null;
  credential_hint: string;
  credential_revision: number;
  authorization_revision: number;
  allowed_event_types: string;
  rate_limit_per_min: number;
  retention_days: number;
  ai_classification_enabled: number;
  last_event_at: string | null;
  last_status: EventSourceStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export function toEventSource(row: EventSourceRow): EventSource {
  let allowed: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_event_types);
    if (Array.isArray(parsed)) allowed = parsed.filter((v): v is string => typeof v === "string");
  } catch {
    allowed = [];
  }
  return {
    id: row.id,
    name: row.name,
    source_type: row.source_type,
    description: row.description,
    enabled: row.enabled === 1,
    auth_type: row.auth_type,
    has_credential: !!(row.credential_hash || row.credential_encrypted),
    credential_hint: row.credential_hint,
    credential_revision: row.credential_revision ?? 1,
    authorization_revision: row.authorization_revision ?? 1,
    allowed_event_types: allowed,
    rate_limit_per_min: row.rate_limit_per_min,
    retention_days: row.retention_days,
    ai_classification_enabled: row.ai_classification_enabled === 1,
    last_event_at: row.last_event_at,
    last_status: row.last_status,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class EventSourceRepository {
  constructor(private readonly db: Database) {}

  list(): EventSource[] {
    return this.db
      .all<EventSourceRow>(`SELECT * FROM tal_event_sources ORDER BY enabled DESC, created_at DESC, id ASC`)
      .map(toEventSource);
  }

  listRaw(): EventSourceRow[] {
    return this.db.all<EventSourceRow>(`SELECT * FROM tal_event_sources ORDER BY created_at DESC, id ASC`);
  }

  count(): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_event_sources`)?.n ?? 0;
  }

  countActive(): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_event_sources WHERE enabled = 1`)?.n ?? 0;
  }

  getRow(id: string): EventSourceRow | null {
    return this.db.one<EventSourceRow>(`SELECT * FROM tal_event_sources WHERE id = ?`, id);
  }

  get(id: string): EventSource | null {
    const row = this.getRow(id);
    return row ? toEventSource(row) : null;
  }

  require(id: string): EventSource {
    const source = this.get(id);
    if (!source) throw new NotFoundError("Event source not found.");
    return source;
  }

  requireRow(id: string): EventSourceRow {
    const row = this.getRow(id);
    if (!row) throw new NotFoundError("Event source not found.");
    return row;
  }

  create(input: {
    id?: string;
    name: string;
    source_type: EventSourceType;
    description: string;
    enabled: boolean;
    auth_type: EventAuthType;
    credential_hash: string | null;
    credential_encrypted: string | null;
    credential_hint: string;
    allowed_event_types: string[];
    rate_limit_per_min: number;
    retention_days: number;
    ai_classification_enabled: boolean;
    created_at?: string;
    updated_at?: string;
  }): EventSource {
    const id = input.id ?? newId();
    const ts = input.created_at ?? now();
    const updated = input.updated_at ?? ts;
    this.db.run(
      `INSERT INTO tal_event_sources (
        id, name, source_type, description, enabled, auth_type,
        credential_hash, credential_encrypted, credential_hint,
        credential_revision, authorization_revision,
        allowed_event_types, rate_limit_per_min, retention_days, ai_classification_enabled,
        last_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 'idle', ?, ?)`,
      id,
      input.name.trim(),
      input.source_type,
      input.description.trim(),
      input.enabled ? 1 : 0,
      input.auth_type,
      input.credential_hash,
      input.credential_encrypted,
      input.credential_hint,
      JSON.stringify(input.allowed_event_types),
      input.rate_limit_per_min,
      input.retention_days,
      input.ai_classification_enabled ? 1 : 0,
      ts,
      updated,
    );
    return this.require(id);
  }

  update(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      enabled: boolean;
      allowed_event_types: string[];
      rate_limit_per_min: number;
      retention_days: number;
      ai_classification_enabled: boolean;
      credential_hash: string | null;
      credential_encrypted: string | null;
      credential_hint: string;
      bump_credential_revision: boolean;
      bump_authorization_revision: boolean;
      last_event_at: string | null;
      last_status: EventSourceStatus;
      last_error: string | null;
    }>,
  ): EventSource {
    const row = this.requireRow(id);
    const updatedAt = now();
    const nextAllowed = patch.allowed_event_types !== undefined ? JSON.stringify(patch.allowed_event_types) : row.allowed_event_types;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    const nextAi = patch.ai_classification_enabled !== undefined ? (patch.ai_classification_enabled ? 1 : 0) : row.ai_classification_enabled;

    // Credential revision controls webhook authentication independently from source authorization
    // revision: credential-only rotation rejects old webhook credentials without invalidating
    // already accepted & authorized events. Authorization changes (enable/disable, allowed event
    // types, AI permission) increment authorization_revision to invalidate obsolete planned actions.
    const credRev = patch.bump_credential_revision ? row.credential_revision + 1 : row.credential_revision;
    const authChanged =
      patch.bump_authorization_revision ||
      nextEnabled !== row.enabled ||
      nextAllowed !== row.allowed_event_types ||
      nextAi !== row.ai_classification_enabled;
    const authRev = authChanged ? row.authorization_revision + 1 : row.authorization_revision;

    this.db.run(
      `UPDATE tal_event_sources SET
        name = ?, description = ?, enabled = ?,
        allowed_event_types = ?, rate_limit_per_min = ?, retention_days = ?,
        ai_classification_enabled = ?,
        credential_hash = ?, credential_encrypted = ?, credential_hint = ?,
        credential_revision = ?, authorization_revision = ?,
        last_event_at = ?, last_status = ?, last_error = ?,
        updated_at = ?
       WHERE id = ?`,
      patch.name !== undefined ? patch.name.trim() : row.name,
      patch.description !== undefined ? patch.description.trim() : row.description,
      nextEnabled,
      nextAllowed,
      patch.rate_limit_per_min !== undefined ? patch.rate_limit_per_min : row.rate_limit_per_min,
      patch.retention_days !== undefined ? patch.retention_days : row.retention_days,
      nextAi,
      patch.credential_hash !== undefined ? patch.credential_hash : row.credential_hash,
      patch.credential_encrypted !== undefined ? patch.credential_encrypted : row.credential_encrypted,
      patch.credential_hint !== undefined ? patch.credential_hint : row.credential_hint,
      credRev,
      authRev,
      patch.last_event_at !== undefined ? patch.last_event_at : row.last_event_at,
      patch.last_status !== undefined ? patch.last_status : row.last_status,
      patch.last_error !== undefined ? patch.last_error : row.last_error,
      updatedAt,
      id,
    );
    return this.require(id);
  }

  recordDelivery(id: string, status: EventSourceStatus, error: string | null = null, eventAt?: string): void {
    const ts = eventAt ?? now();
    this.db.run(
      `UPDATE tal_event_sources SET last_event_at = coalesce(?, last_event_at), last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      eventAt ? ts : null,
      status,
      error ? error.slice(0, 500) : null,
      now(),
      id,
    );
  }

  delete(id: string): void {
    this.requireRow(id);
    this.db.run(`DELETE FROM tal_event_sources WHERE id = ?`, id);
  }
}
