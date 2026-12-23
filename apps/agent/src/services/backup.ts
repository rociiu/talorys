import {
  BACKUP_VERSION,
  EVENT_ACTION_RUN_STATUSES,
  EVENT_ACTION_TYPES,
  EVENT_AUTH_TYPES,
  EVENT_LIMITS,
  EVENT_SOURCE_TYPES,
  EVENT_STATUSES,
  MEMORY_CATEGORIES,
  MEMORY_STATUSES,
  backupSchema,
  eventRuleActionSchema,
  languagePreferenceSchema,
  MAX_MCP_SERVERS,
  MCP_AUTH_TYPES,
  scheduleSpecSchema,
  validatedConditionGroupSchema,
} from "@talorys/shared";
import type { Services } from "./container";
import { ValidationError } from "../api/errors";
import { decodeTools } from "../db/repositories/conversations";
import { allocateNoteRevision } from "../db/repositories/notes";
import { validateEndpoint } from "../mcp/url";
import { FILE_BACKUP_FORMAT, FILE_BACKUP_VERSION } from "@talorys/shared";

/**
 * Settings a backup may never change: they control cost and model behaviour, and a
 * backup file is untrusted input. The owner changes them in Settings instead. The agent
 * name counts because it goes into the system prompt as instructions, not marked as data.
 */
export const IMPORT_IGNORED_SETTINGS = ["model", "limits", "demoMode", "autoMemory", "memoryHistory", "agentName", "webSearch", "files"] as const;

export { exportData } from "./backup-export";

export interface ImportSummary {
  conversations: number;
  messages: number;
  memories: number;
  tasks: number;
  notes: number;
  projects: number;
  automations: number;
  /** Imported automations always arrive paused; the owner enables them. */
  automations_paused: number;
  /** Imported MCP servers arrive disabled, without credentials or enabled tools. */
  mcp_servers: number;
  /** Imported event sources arrive disabled and without credentials. */
  event_sources: number;
  /** Imported event rules arrive disabled until explicitly reviewed. */
  event_rules: number;
  /** Imported historical events are never replayed. */
  events: number;
  /** Metadata-only imported files arrive in `missing` state until verified binaries are restored. */
  files?: number;
  ignored_settings: string[];
}

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/**
 * Merges a backup into the current data inside one transaction. Records are
 * upserted by id, so importing the same backup twice is harmless, nothing
 * that exists only locally is deleted, and a record edited after the backup was
 * made keeps the newer local version. A backup is untrusted input: new automations
 * arrive paused, existing automations and the settings in IMPORT_IGNORED_SETTINGS are
 * never changed, and imported messages can never be retried as owner input.
 */
export async function importData(s: Services, raw: unknown): Promise<ImportSummary> {
  const parsed = backupSchema.safeParse(raw);
  if (!parsed.success) throw ValidationError.fromZod(parsed.error);
  const backup = parsed.data;
  if (backup.version > BACKUP_VERSION) {
    throw new ValidationError(
      `This backup was made by a newer Talorys (format v${backup.version}). Update Talorys first.`,
      { version: backup.version },
      "BACKUP_VERSION_UNSUPPORTED",
    );
  }
  const previousTimezone = s.settings.get().timezone;
  const d = backup.data;
  const db = s.db;
  const now = new Date().toISOString();

  let paused = 0; // existing automations this backup paused
  // The schema validates the compared timestamps but they may carry a UTC offset;
  // normalise to the ISO-UTC shape the app itself writes so text comparisons in
  // the guarded upserts (and against rows this import stores) are correct.
  const iso = (v: string): string => new Date(v).toISOString();

  const summary = db.transaction((): ImportSummary => {
    for (const p of d.projects) {
      db.run(
        `INSERT INTO tal_projects (id, name, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, status = excluded.status, updated_at = excluded.updated_at
         WHERE excluded.updated_at > tal_projects.updated_at`,
        p.id, p.name, str(p.description), pick(p.status, ["active", "paused", "completed", "archived"], "active"), p.created_at, iso(p.updated_at),
      );
    }
    const projectExists = (id: unknown) => typeof id === "string" && !!db.one(`SELECT 1 AS x FROM tal_projects WHERE id = ?`, id);
    for (const c of d.conversations) {
      const protectedFlag = c.doc_protected === true || c.doc_protected === 1 ? 1 : 0;
      // Summaries go into the system prompt but are invisible in the UI, so imported ones are
      // dropped and regenerated from the (visible) messages when needed.
      // Document protection is strictly monotonic: an imported protected conversation stays
      // protected, and an already-protected local conversation can never be unprotected by a backup.
      db.run(
        `INSERT INTO tal_conversations (id, title, summary, summary_upto, doc_protected, doc_protected_at, doc_protected_reason, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = CASE WHEN excluded.updated_at > tal_conversations.updated_at THEN excluded.title ELSE tal_conversations.title END,
           updated_at = CASE WHEN excluded.updated_at > tal_conversations.updated_at THEN excluded.updated_at ELSE tal_conversations.updated_at END,
           doc_protected = max(tal_conversations.doc_protected, excluded.doc_protected),
           doc_protected_at = coalesce(tal_conversations.doc_protected_at, excluded.doc_protected_at),
           doc_protected_reason = coalesce(tal_conversations.doc_protected_reason, excluded.doc_protected_reason)`,
        c.id,
        c.title,
        protectedFlag,
        protectedFlag === 1 ? now : null,
        protectedFlag === 1 ? "backup_import" : null,
        c.created_at,
        iso(c.updated_at),
      );
    }
    const FILE_TOOL_NAMES = new Set(["search_files", "get_file_info", "search_document_content", "read_document_excerpt"]);
    let messages = 0;
    for (const m of d.messages) {
      if (!db.one(`SELECT 1 AS x FROM tal_conversations WHERE id = ?`, m.conversation_id)) continue;
      const decodedTools = decodeTools(m.tools).map(({ approval: _a, plan: _p, ...t }) => t);
      db.run(
        `INSERT INTO tal_messages (id, conversation_id, role, content, tools, status, error, created_at, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import') ON CONFLICT(id) DO NOTHING`,
        // Approvals and task plans refer to drafts in the exporting instance; an imported one could only mislead.
        m.id, m.conversation_id, m.role, m.content, JSON.stringify(decodedTools),
        pick(m.status, ["complete", "error", "cancelled"], "complete"), strOrNull(m.error), m.created_at,
      );
      if (decodedTools.some((t) => FILE_TOOL_NAMES.has(t.name))) {
        s.conversations.markDocumentProtected(m.conversation_id, "backup_import_file_tool");
      }
      messages++;
    }
    const statedDate = (v: unknown) => (typeof v === "string" && /^\d{4}(-\d{2}(-\d{2})?)?$/.test(v) ? v : null);
    const importedLinks: { id: string; superseded_by: string }[] = [];
    for (const m of d.memories) {
      const existing = db.one<{ content: string; updated_at: string }>(`SELECT content, updated_at FROM tal_memories WHERE id = ?`, m.id);
      const updated_at = iso(m.updated_at);
      // Never overwrite a newer local edit with an older backup copy.
      if (existing && existing.updated_at >= updated_at) continue;
      // Older backups (before Smart Memory) have no lifecycle fields: those memories stay current.
      const status = pick(m.status, MEMORY_STATUSES, "active");
      db.run(
        `INSERT INTO tal_memories (id, content, category, source, status, superseded_by, valid_from, valid_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET content = excluded.content, category = excluded.category, status = excluded.status,
           superseded_by = NULL, valid_from = excluded.valid_from, valid_until = excluded.valid_until, updated_at = excluded.updated_at`,
        m.id, m.content, pick(m.category, MEMORY_CATEGORIES, "other"), "import", status,
        statedDate(m.valid_from), statedDate(m.valid_until), m.created_at, updated_at,
      );
      if (typeof m.superseded_by === "string" && m.superseded_by) importedLinks.push({ id: m.id, superseded_by: m.superseded_by });
    }
    // Relationships are restored only when they point at an existing memory and don't form a cycle.
    for (const link of importedLinks) {
      if (!db.one(`SELECT 1 AS x FROM tal_memories WHERE id = ?`, link.superseded_by)) continue;
      if (s.memoryHistory.lifecycle.wouldCycle(link.id, link.superseded_by)) continue;
      db.run(`UPDATE tal_memories SET superseded_by = ? WHERE id = ?`, link.superseded_by, link.id);
    }
    for (const t of d.tasks) {
      const taskStatus = pick(t.status, ["todo", "in_progress", "done"], "todo");
      const importedCompletionVersion =
        typeof t.completion_version === "number" && Number.isInteger(t.completion_version) && t.completion_version >= 0
          ? t.completion_version
          : taskStatus === "done"
            ? 1
            : 0;
      db.run(
        `INSERT INTO tal_tasks (id, title, description, status, priority, due_at, project_id, created_at, updated_at, completed_at, completion_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, description = excluded.description, status = excluded.status,
           priority = excluded.priority, due_at = excluded.due_at, project_id = excluded.project_id, updated_at = excluded.updated_at,
           completed_at = excluded.completed_at,
           completion_version = CASE
             WHEN excluded.status = 'done' AND tal_tasks.status != 'done' THEN max(tal_tasks.completion_version + 1, excluded.completion_version)
             ELSE max(tal_tasks.completion_version, excluded.completion_version)
           END
         WHERE excluded.updated_at > tal_tasks.updated_at`,
        t.id, t.title, str(t.description), taskStatus,
        pick(t.priority, ["low", "medium", "high", "urgent"], "medium"), strOrNull(t.due_at),
        projectExists(t.project_id) ? t.project_id : null, t.created_at, iso(t.updated_at), strOrNull(t.completed_at), importedCompletionVersion,
      );
    }
    for (const n of d.notes) {
      const updatedAt = iso(n.updated_at);
      const existing = db.one<{ updated_at: string }>(`SELECT updated_at FROM tal_notes WHERE id = ?`, n.id);
      // Never overwrite a newer or identical local note, and never bump its revision on a no-op import.
      if (existing && existing.updated_at >= updatedAt) continue;
      const projectId = projectExists(n.project_id) ? n.project_id : null;
      // Always allocate a fresh server-side monotonic revision, ignoring any revision field in the backup.
      const revision = allocateNoteRevision(db);
      if (existing) {
        db.run(
          `UPDATE tal_notes SET revision = ?, title = ?, content = ?, project_id = ?, updated_at = ? WHERE id = ?`,
          revision, n.title, n.content, projectId, updatedAt, n.id,
        );
      } else {
        db.run(
          `INSERT INTO tal_notes (id, revision, title, content, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          n.id, revision, n.title, n.content, projectId, n.created_at, updatedAt,
        );
      }
    }
    let automations = 0;
    for (const a of d.automations) {
      const schedule = scheduleSpecSchema.safeParse(a.schedule);
      if (!schedule.success) continue;
      const kind = pick(a.kind, ["reminder", "task_digest", "agent_prompt"], "reminder");
      // An imported AI prompt must not start running on its own, and an existing automation keeps the
      // owner's version. The one change a backup may make to it is the safe one: pausing it.
      if (db.one(`SELECT 1 AS x FROM tal_automations WHERE id = ?`, a.id)) {
        if (a.enabled === false) {
          paused += db.run(`UPDATE tal_automations SET enabled = 0, status = 'paused', updated_at = ? WHERE id = ? AND enabled = 1`, now, a.id).changes > 0 ? 1 : 0;
        }
        continue;
      }
      db.run(
        `INSERT INTO tal_automations (id, name, kind, message, schedule, enabled, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 'paused', ?, ?)`,
        a.id, a.name, kind, str(a.message), JSON.stringify(schedule.data), str(a.created_at, now), now,
      );
      automations++;
    }
    let mcpServers = 0;
    for (const m of d.mcp_servers) {
      // An imported server never connects or exposes a tool on its own: it arrives disabled, with no
      // credential and no tools, and an existing server keeps the owner's version. Unsafe URLs are skipped.
      if (db.one(`SELECT 1 AS x FROM tal_mcp_servers WHERE id = ?`, m.id) || s.mcp.repo.count() >= MAX_MCP_SERVERS) continue;
      let url: string;
      try {
        url = validateEndpoint(m.url, { development: false }).href;
      } catch {
        continue;
      }
      s.mcp.repo.create({
        id: m.id,
        name: m.name.slice(0, 64),
        url,
        auth_type: pick(m.auth_type, MCP_AUTH_TYPES, "none"),
        enabled: false,
        created_at: str(m.created_at, now),
      });
      mcpServers++;
    }
    // Event sources arrive disabled with no credentials and AI classification off. Existing sources stay untouched.
    let eventSources = 0;
    for (const src of d.event_sources) {
      if (db.one(`SELECT 1 AS x FROM tal_event_sources WHERE id = ?`, src.id)) continue;
      if (s.eventSourcesRepo.count() >= EVENT_LIMITS.maxSources * 2) continue;
      const sourceType = pick(src.source_type, EVENT_SOURCE_TYPES, "generic");
      const authType = sourceType === "github" ? "github_hmac" : pick(src.auth_type, EVENT_AUTH_TYPES, "bearer");
      const allowed = Array.isArray(src.allowed_event_types)
        ? src.allowed_event_types.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 120).slice(0, 30)
        : [];
      const rateLimit =
        typeof src.rate_limit_per_min === "number" && Number.isInteger(src.rate_limit_per_min)
          ? Math.max(1, Math.min(EVENT_LIMITS.maxSourceRateLimitPerMin, src.rate_limit_per_min))
          : EVENT_LIMITS.defaultSourceRateLimitPerMin;
      const retentionDays =
        typeof src.retention_days === "number" && Number.isInteger(src.retention_days)
          ? Math.max(EVENT_LIMITS.minRetentionDays, Math.min(EVENT_LIMITS.maxRetentionDays, src.retention_days))
          : EVENT_LIMITS.defaultRetentionDays;
      s.eventSourcesRepo.create({
        id: src.id,
        name: src.name.slice(0, 80),
        source_type: sourceType,
        description: str(src.description).slice(0, 400),
        enabled: false,
        auth_type: authType,
        credential_hash: null,
        credential_encrypted: null,
        credential_hint: "",
        allowed_event_types: allowed,
        rate_limit_per_min: rateLimit,
        retention_days: retentionDays,
        ai_classification_enabled: false,
        created_at: str(src.created_at, now),
        updated_at: now,
      });
      eventSources++;
    }
    // Event rules arrive disabled with AI classification off until explicitly reviewed by the owner.
    let eventRules = 0;
    for (const rule of d.event_rules) {
      if (db.one(`SELECT 1 AS x FROM tal_event_rules WHERE id = ?`, rule.id)) continue;
      const parsedConditions = validatedConditionGroupSchema.safeParse(rule.conditions ?? { logic: "and", conditions: [] });
      if (!parsedConditions.success) continue;
      const rawActions = Array.isArray(rule.actions) ? rule.actions.slice(0, EVENT_LIMITS.maxActionsPerRule) : [];
      const validActions = rawActions
        .map((a) => eventRuleActionSchema.safeParse(a))
        .filter((r) => r.success)
        .map((r) => r.data);
      if (validActions.length === 0) continue;
      const sourceId = typeof rule.source_id === "string" && db.one(`SELECT 1 AS x FROM tal_event_sources WHERE id = ?`, rule.source_id) ? rule.source_id : null;
      const sourceType = typeof rule.source_type === "string" && (EVENT_SOURCE_TYPES as readonly string[]).includes(rule.source_type) ? (rule.source_type as (typeof EVENT_SOURCE_TYPES)[number]) : null;
      const priority = typeof rule.priority === "number" && Number.isInteger(rule.priority) ? Math.max(0, Math.min(10_000, rule.priority)) : 100;
      const version = typeof rule.version === "number" && Number.isInteger(rule.version) && rule.version >= 1 ? rule.version : 1;
      s.eventRulesRepo.create({
        id: rule.id,
        name: rule.name.slice(0, 120),
        description: str(rule.description).slice(0, 500),
        enabled: false,
        source_id: sourceId,
        source_type: sourceType,
        event_type: rule.event_type.slice(0, EVENT_LIMITS.maxEventTypeLength),
        conditions: parsedConditions.data,
        actions: validActions,
        ai_classification_enabled: false,
        priority,
        version,
        created_at: str(rule.created_at, now),
        updated_at: now,
      });
      eventRules++;
    }
    // Historical events are stored with is_imported = 1, scheduling_state = 'not_needed', and terminal
    // status; they are NEVER replayed, NEVER overwrite live events, and NEVER shadow live dedup keys.
    const encoder = new TextEncoder();
    const safeBoundedJson = (value: unknown, maxBytes: number, fallback: string): string => {
      const encoded = JSON.stringify(value);
      return encoder.encode(encoded).byteLength <= maxBytes ? encoded : fallback;
    };
    let importedEvents = 0;
    for (const ev of d.events) {
      const externalId = ev.external_id.slice(0, EVENT_LIMITS.maxExternalIdLength);
      // Protect existing rows and prevent duplicating an already-present live event.
      if (
        db.one(
          `SELECT 1 AS x FROM tal_events WHERE id = ? OR (source_id = ? AND external_id = ? AND is_imported = 0)`,
          ev.id,
          ev.source_id,
          externalId,
        )
      ) {
        continue;
      }
      const rawStatus = pick(ev.status, EVENT_STATUSES, "completed");
      const safeStatus =
        rawStatus === "pending" || rawStatus === "processing" || rawStatus === "retry_scheduled" || rawStatus === "awaiting_approval"
          ? "cancelled"
          : rawStatus;
      const payloadObj = typeof ev.payload === "object" && ev.payload !== null && !Array.isArray(ev.payload) ? ev.payload : {};
      const payloadStr = safeBoundedJson(payloadObj, EVENT_LIMITS.maxNormalizedPayloadBytes, JSON.stringify({ _truncated: true }));
      const aiStr =
        ev.ai_classification && typeof ev.ai_classification === "object" && !Array.isArray(ev.ai_classification)
          ? safeBoundedJson(ev.ai_classification, 2000, "{}")
          : null;
      const matchedStr = Array.isArray(ev.matched_rules) ? safeBoundedJson(ev.matched_rules, 4000, "[]") : "[]";
      const { changes } = db.run(
        `INSERT INTO tal_events (
          id, source_id, source_name, source_type, event_type, external_id, title, description, payload,
          occurred_at, received_at, processed_at, status, attempts, next_attempt_at, lease_owner, lease_expires_at,
          last_error, scheduling_state, last_schedule_error, source_auth_revision, plan_created_at, plan_warning,
          ai_classification, matched_rule_ids, is_test, is_imported
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'not_needed', NULL, 0, NULL, NULL, ?, ?, ?, 1)
        ON CONFLICT(id) DO NOTHING`,
        ev.id,
        ev.source_id,
        str(ev.source_name, "Imported source").slice(0, 80),
        pick(ev.source_type, EVENT_SOURCE_TYPES, "generic"),
        ev.event_type.slice(0, EVENT_LIMITS.maxEventTypeLength),
        externalId,
        ev.title.slice(0, EVENT_LIMITS.maxTitleLength),
        str(ev.description).slice(0, EVENT_LIMITS.maxDescriptionLength),
        payloadStr,
        strOrNull(ev.occurred_at),
        ev.received_at,
        strOrNull(ev.processed_at) ?? ev.received_at,
        safeStatus,
        typeof ev.attempts === "number" && Number.isInteger(ev.attempts) ? Math.max(0, ev.attempts) : 0,
        strOrNull(ev.last_error),
        aiStr,
        matchedStr,
        ev.is_test === true ? 1 : 0,
      );
      if (changes > 0) importedEvents++;
    }
    // Action runs may ONLY attach to imported events (is_imported = 1). Live events are strictly
    // isolated from backup imports, and imported idempotency keys are namespaced so they can
    // never collide with live action execution keys.
    for (const run of d.event_action_runs) {
      if (!db.one(`SELECT 1 AS x FROM tal_events WHERE id = ? AND is_imported = 1`, run.event_id)) continue;
      const rawRunStatus = pick(run.status, EVENT_ACTION_RUN_STATUSES, "succeeded");
      const safeRunStatus =
        rawRunStatus === "pending" || rawRunStatus === "running" || rawRunStatus === "awaiting_approval"
          ? "cancelled"
          : rawRunStatus;
      const namespacedKey = `import:${run.event_id}:${run.id}`.slice(0, 256);
      db.run(
        `INSERT INTO tal_event_action_runs (
          id, event_id, rule_id, rule_name, rule_version, action_id, action_type, action_config,
          source_auth_revision, approval_expires_at, is_imported, status, idempotency_key,
          attempts, target_entity_type, target_entity_id, rendered_preview, error, created_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, 1, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`,
        run.id,
        run.event_id,
        strOrNull(run.rule_id),
        str(run.rule_name).slice(0, 120),
        typeof run.rule_version === "number" && Number.isInteger(run.rule_version) ? run.rule_version : 0,
        run.action_id.slice(0, 64),
        pick(run.action_type, EVENT_ACTION_TYPES, "record_activity"),
        safeRunStatus,
        namespacedKey,
        typeof run.attempts === "number" && Number.isInteger(run.attempts) ? Math.max(0, run.attempts) : 0,
        strOrNull(run.target_entity_type),
        strOrNull(run.target_entity_id),
        strOrNull(run.error),
        str(run.created_at, now),
        strOrNull(run.started_at),
        strOrNull(run.finished_at),
      );
    }
    // Metadata-only file catalog restore: stage via FileBackupService so missing binaries are explicitly marked `missing`.
    let importedFilesCount = 0;
    if (d.folders.length > 0 || d.files.length > 0 || d.file_versions.length > 0 || d.file_links.length > 0) {
      const fileRes = s.files.backup.importManifest({
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_VERSION,
        snapshot_id: `workspace-import-${backup.exported_at}`.slice(0, 64),
        exported_at: backup.exported_at,
        metadata_only: true,
        folders: d.folders.map((f) => ({
          id: f.id,
          parent_id: strOrNull(f.parent_id),
          name: f.name,
          created_at: f.created_at,
          updated_at: iso(f.updated_at),
        })),
        files: d.files.map((f) => ({
          id: f.id,
          folder_id: strOrNull(f.folder_id),
          name: f.name,
          description: str(f.description),
          favorite: f.favorite === true,
          current_version_id: strOrNull(f.current_version_id),
          state: pick(f.state, ["active", "trashed", "missing"], "missing"),
          created_at: f.created_at,
          updated_at: iso(f.updated_at),
          trashed_at: strOrNull(f.trashed_at),
        })),
        versions: d.file_versions.map((v) => ({
          id: v.id,
          file_id: v.file_id,
          version_number: typeof v.version_number === "number" && Number.isInteger(v.version_number) && v.version_number >= 1 ? v.version_number : 1,
          size_bytes: Math.max(1, Math.floor(v.size_bytes)),
          declared_mime: str(v.declared_mime, "application/octet-stream"),
          detected_mime: str(v.detected_mime, "application/octet-stream"),
          sha256: typeof v.sha256 === "string" && /^[0-9a-f]{64}$/i.test(v.sha256) ? v.sha256 : null,
          state: "missing" as const,
          created_at: v.created_at,
        })),
        links: d.file_links
          .filter((l) => ["task", "project", "note", "message"].includes(l.entity_type))
          .map((l) => ({
            id: l.id,
            entity_type: l.entity_type as "task" | "project" | "note" | "message",
            entity_id: l.entity_id,
            file_id: l.file_id,
            version_id: strOrNull(l.version_id),
            created_at: l.created_at,
          })),
        missing_versions: d.file_versions.map((v) => v.id),
      }, { inTransaction: true });
      importedFilesCount = fileRes.files_imported;
    }

    const settings: Record<string, unknown> = { ...d.settings };
    const ignored = IMPORT_IGNORED_SETTINGS.filter((key) => key in settings);
    for (const key of ignored) delete settings[key];
    // A backup from a newer version may name a language this one doesn't have; keep the current one.
    if ("language" in settings && !languagePreferenceSchema.safeParse(settings.language).success) delete settings.language;
    if (Object.keys(settings).length > 0) {
      // Validated merge; invalid fields are rejected with a clear error.
      s.settings.update(settings as never);
    }
    return {
      conversations: d.conversations.length,
      messages,
      memories: d.memories.length,
      tasks: d.tasks.length,
      notes: d.notes.length,
      projects: d.projects.length,
      automations,
      automations_paused: automations,
      mcp_servers: mcpServers,
      event_sources: eventSources,
      event_rules: eventRules,
      events: importedEvents,
      ...(importedFilesCount > 0 ? { files: importedFilesCount } : {}),
      ignored_settings: [...ignored],
    };
  });

  // Disarm automations the backup paused; a new timezone also moves the owner's existing schedules.
  if (s.settings.get().timezone !== previousTimezone) await s.automations.rearmAll();
  else if (paused > 0) await s.automations.rearmAll({ pausedOnly: true });
  s.activity.record("data.imported", `Imported backup from ${backup.exported_at}`);
  return summary;
}
