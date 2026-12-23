import { backupFragments, BACKUP_FORMAT, BACKUP_MAX_BYTES, BACKUP_VERSION, type Backup, EVENT_LIMITS, TALORYS_VERSION } from "@talorys/shared";
import type { Services } from "./container";

type Collection = Exclude<keyof Backup["data"], "settings">;
type RecordRow = Record<string, unknown>;

function parse(value: unknown, fallback: unknown) {
  if (typeof value !== "string") return value ?? fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

// Explicit projections keep credentials, session state and derived indexes out
// of both export formats. Parents must precede children across file boundaries.
function collections({ db }: Services): Partial<Record<Collection, Iterable<RecordRow>>> {
  function* rows(sql: string, transform?: (row: RecordRow) => RecordRow, ...args: number[]) {
    for (const row of db.iterate<RecordRow>(sql, ...args)) yield transform ? transform(row) : row;
  }
  const hasFileData =
    !!db.one(`SELECT 1 AS x FROM tal_folders LIMIT 1`)
    || !!db.one(`SELECT 1 AS x FROM tal_files WHERE state IN ('active','trashed','missing') LIMIT 1`);
  return {
    projects: rows(`SELECT * FROM tal_projects ORDER BY created_at`),
    conversations: rows(
      `SELECT id, title, summary, summary_upto, doc_protected, created_at, updated_at FROM tal_conversations ORDER BY created_at`,
      (row) => {
        const { doc_protected, ...rest } = row;
        return doc_protected === 1 ? { ...rest, doc_protected: true } : rest;
      },
    ),
    messages: rows(`SELECT id, conversation_id, role, content, tools, status, error, created_at FROM tal_messages ORDER BY created_at ASC, rowid ASC`),
    // Walk backwards from current facts. LEFT JOIN also retains orphaned rows.
    memories: rows(`WITH RECURSIVE chain(id, depth) AS (
      SELECT id, 0 FROM tal_memories WHERE superseded_by IS NULL
      UNION ALL SELECT m.id, c.depth + 1 FROM tal_memories m JOIN chain c ON m.superseded_by = c.id
    ) SELECT m.id, content, category, source, status, superseded_by, valid_from, valid_until, created_at, updated_at
      FROM tal_memories m LEFT JOIN chain c ON c.id = m.id ORDER BY c.depth, created_at`),
    tasks: rows(`SELECT * FROM tal_tasks ORDER BY created_at`),
    notes: rows(`SELECT id, title, content, project_id, created_at, updated_at FROM tal_notes ORDER BY created_at`),
    automations: rows(`SELECT id, name, kind, message, schedule, enabled, created_at, updated_at FROM tal_automations`,
      (row) => ({ ...row, schedule: JSON.parse(String(row.schedule)), enabled: row.enabled === 1 })),
    mcp_servers: rows(`SELECT id, name, url, auth_type, created_at FROM tal_mcp_servers ORDER BY created_at`),
    event_sources: rows(`SELECT id, name, source_type, description, auth_type, allowed_event_types, rate_limit_per_min, retention_days, created_at, updated_at
      FROM tal_event_sources ORDER BY created_at`, (row) => ({ ...row, allowed_event_types: parse(row.allowed_event_types, []) })),
    event_rules: rows(`SELECT id, name, description, enabled, source_id, source_type, event_type, conditions, actions, priority, version, created_at, updated_at
      FROM tal_event_rules ORDER BY priority ASC, created_at ASC`, (row) => ({
      ...row, enabled: row.enabled === 1,
      conditions: parse(row.conditions, { logic: "and", conditions: [] }), actions: parse(row.actions, []),
    })),
    events: rows(`SELECT id, source_id, source_name, source_type, event_type, external_id, title, description, payload,
      occurred_at, received_at, processed_at, status, attempts, last_error, ai_classification, matched_rule_ids, is_test
      FROM tal_events ORDER BY received_at DESC LIMIT ?`, (row) => ({
      ...row, payload: parse(row.payload, {}), ai_classification: parse(row.ai_classification, null),
      matched_rules: parse(row.matched_rule_ids, []), is_test: row.is_test === 1,
    }), EVENT_LIMITS.maxRetainedEvents),
    event_action_runs: rows(`SELECT id, event_id, rule_id, rule_name, rule_version, action_id, action_type, status, idempotency_key,
      attempts, target_entity_type, target_entity_id, error, created_at, started_at, finished_at
      FROM tal_event_action_runs ORDER BY created_at DESC LIMIT ?`, (row) => row, EVENT_LIMITS.maxRetainedEvents * 2),
    // Additive metadata-only file catalog & links: included only when files/folders exist so standard backups keep identical keys.
    ...(hasFileData
      ? {
          folders: rows(`WITH RECURSIVE tree(id, depth) AS (
            SELECT id, 0 FROM tal_folders WHERE parent_id IS NULL
            UNION ALL SELECT f.id, t.depth + 1 FROM tal_folders f JOIN tree t ON f.parent_id = t.id WHERE t.depth < 20
          ) SELECT f.id, f.parent_id, f.name, f.created_at, f.updated_at
            FROM tal_folders f LEFT JOIN tree t ON t.id = f.id ORDER BY coalesce(t.depth, 999) ASC, f.created_at ASC`),
          files: rows(`SELECT id, folder_id, name, description, favorite, current_version_id, state, created_at, updated_at, trashed_at
            FROM tal_files WHERE state IN ('active','trashed','missing') ORDER BY created_at ASC`, (row) => ({
            ...row, favorite: row.favorite === 1,
          })),
          file_versions: rows(`SELECT v.id, v.file_id, v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.sha256, v.state, v.created_at
            FROM tal_file_versions v JOIN tal_files f ON f.id = v.file_id
            WHERE f.state IN ('active','trashed','missing') AND v.state IN ('ready','missing')
            ORDER BY v.created_at ASC, v.version_number ASC`),
          file_links: rows(`SELECT id, 'task' AS entity_type, task_id AS entity_id, file_id, version_id, created_at FROM tal_task_files
            UNION ALL SELECT id, 'project' AS entity_type, project_id AS entity_id, file_id, version_id, created_at FROM tal_project_files
            UNION ALL SELECT id, 'note' AS entity_type, note_id AS entity_id, file_id, version_id, created_at FROM tal_note_files
            UNION ALL SELECT id, 'message' AS entity_type, message_id AS entity_id, file_id, version_id, created_at FROM tal_message_files
            WHERE unavailable = 0 AND file_id IS NOT NULL`),
        }
      : {}),
  };
}

function fragments(s: Services, parts: boolean, limit: number) {
  return backupFragments(
    { format: BACKUP_FORMAT, version: BACKUP_VERSION, exported_at: new Date().toISOString(), app_version: TALORYS_VERSION },
    s.settings.get(), collections(s), parts ? limit : undefined,
  );
}

const encoder = new TextEncoder();

/** Synchronous materialization for small in-process consumers only. */
export function exportData(s: Services): Backup {
  return JSON.parse([...fragments(s, false, Infinity)].join(""));
}

export function exportStream(s: Services, parts: boolean, limit = BACKUP_MAX_BYTES) {
  const { db } = s;
  db.run("INSERT OR IGNORE INTO tal_export_snapshot (id, token) VALUES (1, ?)", crypto.randomUUID());
  const snapshot = () => db.one<{ token: string }>("SELECT token FROM tal_export_snapshot WHERE id = 1")?.token;
  const token = snapshot();
  const source = fragments(s, parts, limit);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      // No await between checking the token and finishing a chunk. Any
      // interleaved source mutation invalidates all readers of this snapshot.
      if (!token || snapshot() !== token) {
        source.return(undefined);
        controller.error(new Error("Data changed during export. Retry the backup."));
        return;
      }
      let chunk = "";
      while (chunk.length < 64 * 1024) {
        const item = source.next();
        if (item.done) {
          if (chunk) controller.enqueue(encoder.encode(chunk));
          controller.close();
          return;
        }
        chunk += item.value;
      }
      controller.enqueue(encoder.encode(chunk));
    },
    cancel() { source.return(undefined); },
  });
}
