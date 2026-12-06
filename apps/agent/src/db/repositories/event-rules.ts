import type { EventConditionGroup, EventRule, EventRuleAction, EventSourceType } from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { NotFoundError } from "../../api/errors";

export interface EventRuleRow {
  id: string;
  name: string;
  description: string;
  enabled: number;
  source_id: string | null;
  source_type: EventSourceType | null;
  event_type: string;
  conditions: string;
  actions: string;
  ai_classification_enabled: number;
  priority: number;
  version: number;
  last_matched_at: string | null;
  last_status: EventRule["last_status"];
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const EMPTY_CONDITIONS: EventConditionGroup = { logic: "and", conditions: [] };

export function toEventRule(row: EventRuleRow): EventRule {
  let conditions: EventConditionGroup = EMPTY_CONDITIONS;
  let actions: EventRuleAction[] = [];
  try {
    conditions = JSON.parse(row.conditions) as EventConditionGroup;
  } catch {
    conditions = EMPTY_CONDITIONS;
  }
  try {
    const parsed = JSON.parse(row.actions);
    if (Array.isArray(parsed)) actions = parsed as EventRuleAction[];
  } catch {
    actions = [];
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    source_id: row.source_id,
    source_type: row.source_type,
    event_type: row.event_type,
    conditions,
    actions,
    ai_classification_enabled: row.ai_classification_enabled === 1,
    priority: row.priority,
    version: row.version,
    last_matched_at: row.last_matched_at,
    last_status: row.last_status,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class EventRuleRepository {
  constructor(private readonly db: Database) {}

  /** Deterministic ordering: enabled first, priority ASC, created_at ASC, id ASC. */
  list(): EventRule[] {
    return this.db
      .all<EventRuleRow>(`SELECT * FROM tal_event_rules ORDER BY priority ASC, created_at ASC, id ASC`)
      .map(toEventRule);
  }

  listEnabled(): EventRule[] {
    return this.db
      .all<EventRuleRow>(`SELECT * FROM tal_event_rules WHERE enabled = 1 ORDER BY priority ASC, created_at ASC, id ASC`)
      .map(toEventRule);
  }

  count(): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_event_rules`)?.n ?? 0;
  }

  countEnabled(): number {
    return this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_event_rules WHERE enabled = 1`)?.n ?? 0;
  }

  get(id: string): EventRule | null {
    const row = this.db.one<EventRuleRow>(`SELECT * FROM tal_event_rules WHERE id = ?`, id);
    return row ? toEventRule(row) : null;
  }

  require(id: string): EventRule {
    const rule = this.get(id);
    if (!rule) throw new NotFoundError("Event rule not found.");
    return rule;
  }

  create(input: {
    id?: string;
    name: string;
    description: string;
    enabled: boolean;
    source_id: string | null;
    source_type: EventSourceType | null;
    event_type: string;
    conditions: EventConditionGroup;
    actions: EventRuleAction[];
    ai_classification_enabled: boolean;
    priority: number;
    version?: number;
    created_at?: string;
    updated_at?: string;
  }): EventRule {
    const id = input.id ?? newId();
    const ts = input.created_at ?? now();
    const updated = input.updated_at ?? ts;
    this.db.run(
      `INSERT INTO tal_event_rules (
        id, name, description, enabled, source_id, source_type, event_type,
        conditions, actions, ai_classification_enabled, priority, version,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name.trim(),
      input.description.trim(),
      input.enabled ? 1 : 0,
      input.source_id,
      input.source_type,
      input.event_type,
      JSON.stringify(input.conditions),
      JSON.stringify(input.actions),
      input.ai_classification_enabled ? 1 : 0,
      input.priority,
      input.version ?? 1,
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
      source_id: string | null;
      source_type: EventSourceType | null;
      event_type: string;
      conditions: EventConditionGroup;
      actions: EventRuleAction[];
      ai_classification_enabled: boolean;
      priority: number;
    }>,
  ): EventRule {
    const existing = this.require(id);
    const nextSourceId = patch.source_id !== undefined ? patch.source_id : existing.source_id;
    const nextSourceType = patch.source_type !== undefined ? patch.source_type : existing.source_type;
    const nextEventType = patch.event_type !== undefined ? patch.event_type : existing.event_type;
    const nextConditions = patch.conditions !== undefined ? patch.conditions : existing.conditions;
    const nextActions = patch.actions !== undefined ? patch.actions : existing.actions;

    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextAi = patch.ai_classification_enabled !== undefined ? patch.ai_classification_enabled : existing.ai_classification_enabled;

    // Bump version whenever authorization-relevant fields change (including enable/disable and AI
    // permission) so stale retries or disable/re-enable cycles cannot revive obsolete actions.
    const materiallyChanged =
      nextEnabled !== existing.enabled ||
      nextAi !== existing.ai_classification_enabled ||
      nextSourceId !== existing.source_id ||
      nextSourceType !== existing.source_type ||
      nextEventType !== existing.event_type ||
      JSON.stringify(nextConditions) !== JSON.stringify(existing.conditions) ||
      JSON.stringify(nextActions) !== JSON.stringify(existing.actions);

    const nextVersion = materiallyChanged ? existing.version + 1 : existing.version;
    this.db.run(
      `UPDATE tal_event_rules SET
        name = ?, description = ?, enabled = ?, source_id = ?, source_type = ?, event_type = ?,
        conditions = ?, actions = ?, ai_classification_enabled = ?, priority = ?, version = ?,
        updated_at = ?
       WHERE id = ?`,
      patch.name !== undefined ? patch.name.trim() : existing.name,
      patch.description !== undefined ? patch.description.trim() : existing.description,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
      nextSourceId,
      nextSourceType,
      nextEventType,
      JSON.stringify(nextConditions),
      JSON.stringify(nextActions),
      patch.ai_classification_enabled !== undefined ? (patch.ai_classification_enabled ? 1 : 0) : existing.ai_classification_enabled ? 1 : 0,
      patch.priority !== undefined ? patch.priority : existing.priority,
      nextVersion,
      now(),
      id,
    );
    return this.require(id);
  }

  recordExecution(id: string, status: NonNullable<EventRule["last_status"]>, error: string | null = null): void {
    this.db.run(
      `UPDATE tal_event_rules SET last_matched_at = ?, last_status = ?, last_error = ? WHERE id = ?`,
      now(),
      status,
      error ? error.slice(0, 500) : null,
      id,
    );
  }

  disableForSource(sourceId: string): number {
    return this.db.run(
      `UPDATE tal_event_rules SET enabled = 0, updated_at = ? WHERE source_id = ? AND enabled = 1`,
      now(),
      sourceId,
    ).changes;
  }

  delete(id: string): void {
    this.require(id);
    this.db.run(`DELETE FROM tal_event_rules WHERE id = ?`, id);
  }
}
