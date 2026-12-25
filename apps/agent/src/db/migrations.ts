import type { Database } from "./database";

/**
 * Versioned, append-only schema migrations for Talorys data.
 *
 * Rules:
 *  - Never edit or reorder an existing migration; add a new one.
 *  - Migrations must be non-destructive (no DROP of owner data).
 *  - All tables are prefixed `tal_` so they never collide with the
 *    Agents SDK's internal `cf_agents_*` tables.
 */
export interface Migration {
  version: number;
  name: string;
  statements: string[];
  /** Conditional data migration, in the same transaction as the schema version. */
  after?: (db: Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS tal_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT,
        summary_upto TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES tal_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user','assistant')),
        content TEXT NOT NULL,
        tools TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'complete',
        error TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_messages_conv ON tal_messages(conversation_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS tal_memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium',
        due_at TEXT,
        project_id TEXT REFERENCES tal_projects(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS tal_tasks_status_due ON tal_tasks(status, due_at)`,
      `CREATE TABLE IF NOT EXISTS tal_notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        project_id TEXT REFERENCES tal_projects(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        schedule TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'scheduled',
        schedule_id TEXT,
        next_run TEXT,
        last_run TEXT,
        last_result TEXT,
        last_error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        automation_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS tal_runs_started ON tal_automation_runs(started_at)`,
      `CREATE TABLE IF NOT EXISTS tal_notifications (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        automation_id TEXT,
        read_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_activity (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tal_sessions (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT ''
      )`,
      `CREATE TABLE IF NOT EXISTS tal_login_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client TEXT NOT NULL,
        success INTEGER NOT NULL,
        at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_login_attempts_at ON tal_login_attempts(at)`,
      `CREATE TABLE IF NOT EXISTS tal_usage_daily (
        day TEXT PRIMARY KEY,
        ai_requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        scheduled_ai_runs INTEGER NOT NULL DEFAULT 0,
        ai_errors INTEGER NOT NULL DEFAULT 0
      )`,
      // Full-text indexes (external content, kept in sync by triggers).
      `CREATE VIRTUAL TABLE IF NOT EXISTS tal_memories_fts USING fts5(content, content='tal_memories', content_rowid='rowid')`,
      `CREATE TRIGGER IF NOT EXISTS tal_memories_ai AFTER INSERT ON tal_memories BEGIN
        INSERT INTO tal_memories_fts(rowid, content) VALUES (new.rowid, new.content);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_memories_ad AFTER DELETE ON tal_memories BEGIN
        INSERT INTO tal_memories_fts(tal_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_memories_au AFTER UPDATE ON tal_memories BEGIN
        INSERT INTO tal_memories_fts(tal_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        INSERT INTO tal_memories_fts(rowid, content) VALUES (new.rowid, new.content);
      END`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS tal_notes_fts USING fts5(title, content, content='tal_notes', content_rowid='rowid')`,
      `CREATE TRIGGER IF NOT EXISTS tal_notes_ai AFTER INSERT ON tal_notes BEGIN
        INSERT INTO tal_notes_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_notes_ad AFTER DELETE ON tal_notes BEGIN
        INSERT INTO tal_notes_fts(tal_notes_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_notes_au AFTER UPDATE ON tal_notes BEGIN
        INSERT INTO tal_notes_fts(tal_notes_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
        INSERT INTO tal_notes_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END`,
    ],
  },
  {
    version: 2,
    name: "pending destructive actions",
    statements: [
      `CREATE TABLE IF NOT EXISTS tal_pending_actions (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES tal_conversations(id) ON DELETE CASCADE,
        tool TEXT NOT NULL,
        target_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','cancelled','failed')),
        error TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT
      )`,
    ],
  },
  {
    version: 3,
    name: "message provenance",
    statements: [`ALTER TABLE tal_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'chat'`],
  },
  {
    version: 4,
    name: "memory history",
    statements: [
      // Lifecycle columns. Existing memories stay current ("active") with no relationships.
      `ALTER TABLE tal_memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`,
      `ALTER TABLE tal_memories ADD COLUMN superseded_by TEXT`,
      `ALTER TABLE tal_memories ADD COLUMN valid_from TEXT`,
      `ALTER TABLE tal_memories ADD COLUMN valid_until TEXT`,
      `CREATE INDEX IF NOT EXISTS tal_memories_status ON tal_memories(status, updated_at)`,
      `CREATE INDEX IF NOT EXISTS tal_memories_superseded_by ON tal_memories(superseded_by)`,
      `CREATE TABLE IF NOT EXISTS tal_memory_reviews (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        other_id TEXT NOT NULL,
        relationship TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_memory_reviews_memory ON tal_memory_reviews(memory_id)`,
      `CREATE INDEX IF NOT EXISTS tal_memory_reviews_other ON tal_memory_reviews(other_id)`,
    ],
  },
  {
    version: 5,
    name: "approval target versions",
    statements: [
      `ALTER TABLE tal_pending_actions ADD COLUMN target_version TEXT`,
      `ALTER TABLE tal_pending_actions ADD COLUMN payload TEXT`,
      `ALTER TABLE tal_pending_actions ADD COLUMN preview TEXT`,
    ],
  },
  {
    version: 6,
    name: "web push subscriptions",
    statements: [
      // Device-specific secrets: never exported in backups.
      `CREATE TABLE IF NOT EXISTS tal_push_subscriptions (
        id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_success_at TEXT,
        failures INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 7,
    name: "token provenance and model consumption",
    statements: [
      `CREATE TABLE tal_model_usage_daily (
        day TEXT NOT NULL,
        model TEXT NOT NULL,
        billable INTEGER NOT NULL,
        input_tokens_reported INTEGER NOT NULL DEFAULT 0,
        output_tokens_reported INTEGER NOT NULL DEFAULT 0,
        input_tokens_estimated INTEGER NOT NULL DEFAULT 0,
        output_tokens_estimated INTEGER NOT NULL DEFAULT 0,
        embedding_requests INTEGER NOT NULL DEFAULT 0,
        neurons_estimate REAL NOT NULL DEFAULT 0,
        cost_usd_estimate REAL NOT NULL DEFAULT 0,
        priced_calls INTEGER NOT NULL DEFAULT 0,
        unpriced_calls INTEGER NOT NULL DEFAULT 0,
        mock_calls INTEGER NOT NULL DEFAULT 0,
        -- Written only below: pre-provenance embedding estimates. Never priced.
        input_tokens_legacy INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, model, billable)
      )`,
    ],
    after: (db) => {
      // Semantic tables are lazy. Old embedding estimates join legacy chat tokens: unknown model
      // and provenance, so neither current "est." tokens nor unpriced calls.
      if (db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tal_semantic_usage'`)) {
        db.run(
          `INSERT INTO tal_model_usage_daily (day, model, billable, input_tokens_legacy, embedding_requests)
           SELECT day, '(legacy embeddings)', 1, embedded_tokens_estimate, embedding_requests
           FROM tal_semantic_usage`,
        );
      }
      // Existing tal_usage_daily token columns stay untouched: provenance/model are unknown.
    },
  },
  {
    version: 8,
    name: "remote access tokens",
    statements: [
      // Credentials: only HMAC(SESSION_SECRET, token) is stored, and backups never export them.
      `CREATE TABLE tal_remote_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        hint TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('read','write')),
        created_at TEXT NOT NULL,
        last_used_at TEXT
      )`,
      `CREATE TABLE tal_remote_auth_failures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client TEXT NOT NULL,
        at INTEGER NOT NULL
      )`,
      `CREATE INDEX tal_remote_auth_failures_at ON tal_remote_auth_failures(at)`,
    ],
  },
  {
    version: 9,
    name: "daily remote auth failure counter",
    statements: [
      // One row per day, so a flood of rejected tokens never grows the activity log.
      `CREATE TABLE tal_remote_auth_failure_days (
        day TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 10,
    name: "daily remote write counter",
    statements: [
      // Per-token per day, so a busy write token never grows the activity log unbounded.
      `CREATE TABLE tal_remote_write_days (
        day TEXT NOT NULL,
        token_id TEXT NOT NULL,
        writes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, token_id)
      )`,
    ],
  },
  {
    version: 11,
    name: "task plan drafts",
    statements: [
      // Plans the agent proposed in chat. Tasks are created only when the owner confirms one.
      // Drafts are conversation-bound and never exported in backups, like pending actions.
      `CREATE TABLE tal_task_plan_drafts (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES tal_conversations(id) ON DELETE CASCADE,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','cancelled')),
        revision INTEGER NOT NULL DEFAULT 1,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        confirmed_at TEXT
      )`,
      `CREATE INDEX tal_task_plan_drafts_created ON tal_task_plan_drafts(created_at)`,
    ],
  },
  {
    version: 12,
    name: "remote mcp servers",
    statements: [
      // Remote MCP servers the owner connected. `credential` is AES-GCM ciphertext (src/mcp/credentials.ts),
      // never plaintext: a bearer token, or the OAuth record (tokens, client, PKCE verifier, pending state).
      // `slug` names the server's tools and never changes after creation.
      `CREATE TABLE tal_mcp_servers (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        auth_type TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none','bearer','oauth')),
        credential TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('connected','auth_required','disconnected','error')),
        last_error TEXT,
        -- A pending OAuth sign-in the owner opens from Settings (not secret: the callback also needs the owner's session).
        authorize_url TEXT,
        authorize_expires TEXT,
        discovered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // The last discovered catalog. A tool reaches the model only while enabled and while its
      // definition still matches the one the owner reviewed (`reviewed_hash`).
      `CREATE TABLE tal_mcp_tools (
        server_id TEXT NOT NULL REFERENCES tal_mcp_servers(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        exposed_name TEXT NOT NULL UNIQUE,
        title TEXT,
        description TEXT NOT NULL DEFAULT '',
        input_schema TEXT NOT NULL,
        annotations TEXT,
        schema_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','removed','invalid')),
        invalid_reason TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        policy TEXT NOT NULL DEFAULT 'approve' CHECK (policy IN ('approve','auto')),
        reviewed_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (server_id, name)
      )`,
      // What an approved external call returned, so the model can see it in later turns.
      `ALTER TABLE tal_pending_actions ADD COLUMN result TEXT`,
    ],
  },
  {
    version: 13,
    name: "event ingestion pipeline",
    statements: [
      // Authorized external event sources. Generic tokens are stored only as keyed HMAC hashes;
      // GitHub webhook signing secrets are AES-256-GCM encrypted under EVENT_CREDENTIAL_KEY.
      `CREATE TABLE IF NOT EXISTS tal_event_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK (source_type IN ('generic','github','home_assistant','ios_shortcuts','custom')),
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        auth_type TEXT NOT NULL CHECK (auth_type IN ('bearer','github_hmac')),
        credential_hash TEXT,
        credential_encrypted TEXT,
        credential_hint TEXT NOT NULL DEFAULT '',
        credential_revision INTEGER NOT NULL DEFAULT 1,
        authorization_revision INTEGER NOT NULL DEFAULT 1,
        allowed_event_types TEXT NOT NULL DEFAULT '[]',
        rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
        retention_days INTEGER NOT NULL DEFAULT 30,
        ai_classification_enabled INTEGER NOT NULL DEFAULT 0,
        last_event_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle','healthy','error','rate_limited')),
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // Persisted normalized events. Deduplicated atomically per (source_id, external_id).
      `CREATE TABLE IF NOT EXISTS tal_events (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        event_type TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        payload TEXT NOT NULL DEFAULT '{}',
        occurred_at TEXT,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','partially_failed','ignored','awaiting_approval','retry_scheduled','failed','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        last_error TEXT,
        scheduling_state TEXT NOT NULL DEFAULT 'needed' CHECK (scheduling_state IN ('needed','scheduled','not_needed')),
        last_schedule_error TEXT,
        source_auth_revision INTEGER NOT NULL DEFAULT 0,
        plan_created_at TEXT,
        plan_warning TEXT,
        ai_classification TEXT,
        matched_rule_ids TEXT NOT NULL DEFAULT '[]',
        is_test INTEGER NOT NULL DEFAULT 0,
        is_imported INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS tal_events_source_ext_live ON tal_events(source_id, external_id) WHERE is_imported = 0`,
      `CREATE INDEX IF NOT EXISTS tal_events_status_next ON tal_events(status, next_attempt_at, received_at)`,
      `CREATE INDEX IF NOT EXISTS tal_events_source_received ON tal_events(source_id, received_at DESC)`,
      `CREATE INDEX IF NOT EXISTS tal_events_received ON tal_events(received_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS tal_events_lease ON tal_events(status, lease_expires_at)`,
      `CREATE INDEX IF NOT EXISTS tal_events_sched ON tal_events(scheduling_state, status)`,
      // Deterministic owner-authored rules (Trigger -> Conditions -> Ordered Actions).
      `CREATE TABLE IF NOT EXISTS tal_event_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        source_id TEXT,
        source_type TEXT,
        event_type TEXT NOT NULL,
        conditions TEXT NOT NULL DEFAULT '{"logic":"and","conditions":[]}',
        actions TEXT NOT NULL DEFAULT '[]',
        ai_classification_enabled INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 100,
        version INTEGER NOT NULL DEFAULT 1,
        last_matched_at TEXT,
        last_status TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_event_rules_enabled ON tal_event_rules(enabled, priority, created_at)`,
      // Individual action executions and approval requests, protected by unique stable idempotency keys.
      `CREATE TABLE IF NOT EXISTS tal_event_action_runs (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES tal_events(id) ON DELETE CASCADE,
        rule_id TEXT,
        rule_name TEXT NOT NULL DEFAULT '',
        rule_version INTEGER NOT NULL DEFAULT 0,
        action_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        action_config TEXT,
        source_auth_revision INTEGER NOT NULL DEFAULT 0,
        approval_expires_at TEXT,
        is_imported INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','skipped','awaiting_approval','cancelled')),
        idempotency_key TEXT NOT NULL UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        target_entity_type TEXT,
        target_entity_id TEXT,
        rendered_preview TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS tal_event_action_runs_event ON tal_event_action_runs(event_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS tal_event_action_runs_status ON tal_event_action_runs(status, created_at)`,
      `CREATE INDEX IF NOT EXISTS tal_event_action_runs_rule ON tal_event_action_runs(rule_id, status)`,
      // Bounded deduplication tombstones so deleting historical events does not allow immediate replay.
      `CREATE TABLE IF NOT EXISTS tal_event_dedup (
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (source_id, external_id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_event_dedup_expires ON tal_event_dedup(expires_at)`,
      // Bounded daily counters for global event quotas, AI classification caps, and auth/failure metrics.
      `CREATE TABLE IF NOT EXISTS tal_event_daily_counts (
        day TEXT PRIMARY KEY,
        accepted_events INTEGER NOT NULL DEFAULT 0,
        ai_classifications INTEGER NOT NULL DEFAULT 0,
        auth_failures INTEGER NOT NULL DEFAULT 0,
        failure_notifications INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 14,
    name: "task completion version",
    statements: [
      `ALTER TABLE tal_tasks ADD COLUMN completion_version INTEGER NOT NULL DEFAULT 0`,
      `UPDATE tal_tasks SET completion_version = 1 WHERE status = 'done' AND completion_version = 0`,
    ],
  },
  {
    version: 15,
    name: "optimistic note edits",
    statements: [
      `ALTER TABLE tal_notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS tal_notes_project_updated ON tal_notes(project_id, updated_at DESC, id)`,
    ],
  },
  {
    version: 16,
    name: "invalidate active export snapshots on source writes",
    statements: [
      `CREATE TABLE IF NOT EXISTS tal_export_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL)`,
      // A single shared token, invalidated once per snapshot. No per-row version
      // writes during normal operation. Ignore session, usage and cache updates.
      ...["settings", "projects", "conversations", "messages", "memories", "tasks", "notes", "automations",
        "mcp_servers", "event_sources", "event_rules", "events", "event_action_runs"].flatMap((table) =>
        ["INSERT", "UPDATE", "DELETE"].map((op) => {
          const filter = table === "settings" ? `WHEN ${op === "DELETE" ? "OLD" : "NEW"}.key = 'app.settings'` : "";
          return `CREATE TRIGGER IF NOT EXISTS tal_export_${table}_${op} AFTER ${op} ON tal_${table}
            ${filter} BEGIN DELETE FROM tal_export_snapshot WHERE id = 1; END`;
        }),
      ),
    ],
  },
  {
    version: 17,
    name: "monotonic note revision allocator",
    statements: [
      // Persisted monotonic counter so deleting and restoring a note from backup
      // can never reuse a previously issued concurrency revision (ABA).
      `CREATE TABLE IF NOT EXISTS tal_note_revision_seq (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_revision INTEGER NOT NULL CHECK (next_revision >= 1)
      )`,
      `INSERT OR IGNORE INTO tal_note_revision_seq (id, next_revision)
       VALUES (1, max(1, coalesce((SELECT max(revision) + 1 FROM tal_notes), 1)))`,
    ],
  },
  {
    version: 18,
    name: "durable chat tool execution and approval claims",
    statements: [
      `ALTER TABLE tal_pending_actions ADD COLUMN claimed_at TEXT`,
      `ALTER TABLE tal_conversations ADD COLUMN summary_upto_id TEXT`,
      `CREATE TABLE IF NOT EXISTS tal_chat_tool_runs (
        user_message_id TEXT NOT NULL REFERENCES tal_messages(id) ON DELETE CASCADE,
        signature TEXT NOT NULL,
        tool TEXT NOT NULL,
        label TEXT NOT NULL,
        outcome TEXT,
        PRIMARY KEY (user_message_id, signature)
      )`,
      `CREATE TABLE IF NOT EXISTS tal_chat_turns (
        user_message_id TEXT PRIMARY KEY REFERENCES tal_messages(id) ON DELETE CASCADE,
        assistant_message_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        partial_text TEXT NOT NULL DEFAULT ''
      )`,
    ],
  },
  {
    version: 19,
    name: "durable turn uncertainty, resumable summary cursor, and mcp auth generation",
    statements: [
      `CREATE TABLE IF NOT EXISTS tal_chat_turn_uncertainty (
        user_message_id TEXT PRIMARY KEY REFERENCES tal_messages(id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        tools TEXT NOT NULL DEFAULT '[]',
        recorded_at TEXT NOT NULL
      )`,
      `ALTER TABLE tal_conversations ADD COLUMN summary_upto_offset INTEGER`,
      `ALTER TABLE tal_mcp_servers ADD COLUMN auth_generation INTEGER NOT NULL DEFAULT 1`,
    ],
    after: (db) => {
      // Conservatively invalidate unclaimed legacy pending MCP approvals created before
      // authorization-generation binding existed rather than assuming they match the current account.
      const at = new Date().toISOString();
      const reason = "This approval predates authorization identity binding. Ask again to get a new approval.";
      const rows = db.all<{ id: string; conversation_id: string }>(
        `SELECT id, conversation_id FROM tal_pending_actions WHERE status = 'pending' AND claimed_at IS NULL AND tool LIKE 'mcp_%'`,
      );
      for (const row of rows) {
        db.run(
          `UPDATE tal_pending_actions SET status = 'failed', error = ?, resolved_at = ? WHERE id = ? AND status = 'pending' AND claimed_at IS NULL`,
          reason,
          at,
          row.id,
        );
        const messages = db.all<{ id: string; tools: string }>(
          `SELECT id, tools FROM tal_messages WHERE conversation_id = ? AND tools LIKE ?`,
          row.conversation_id,
          `%${row.id}%`,
        );
        for (const m of messages) {
          try {
            const parsed = JSON.parse(m.tools);
            if (!Array.isArray(parsed)) continue;
            let changed = false;
            const updated = parsed.map((item: unknown) => {
              if (item && typeof item === "object" && "approval" in item) {
                const approval = (item as { approval?: Record<string, unknown> }).approval;
                if (approval && approval.id === row.id) {
                  changed = true;
                  return { ...item, approval: { ...approval, status: "failed", error: reason } };
                }
              }
              return item;
            });
            if (changed) db.run(`UPDATE tal_messages SET tools = ? WHERE id = ?`, JSON.stringify(updated), m.id);
          } catch {
            // Ignore malformed JSON in legacy messages; decodeTools drops malformed entries on read.
          }
        }
      }
    },
  },
  {
    version: 20,
    name: "files library, immutable versions, uploads, typed links, extraction index and jobs",
    statements: [
      // Monotonic revision sequence shared across files & folders to prevent ABA revision reuse.
      `CREATE TABLE IF NOT EXISTS tal_file_revision_seq (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_revision INTEGER NOT NULL CHECK (next_revision >= 1)
      )`,
      `INSERT OR IGNORE INTO tal_file_revision_seq (id, next_revision) VALUES (1, 1)`,

      // Virtual folder hierarchy (root represented by parent_id IS NULL).
      `CREATE TABLE IF NOT EXISTS tal_folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES tal_folders(id) ON DELETE RESTRICT,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS tal_folders_parent_name ON tal_folders(coalesce(parent_id, ''), name_key)`,
      `CREATE INDEX IF NOT EXISTS tal_folders_parent ON tal_folders(parent_id, name_key)`,

      // Logical file entities; only completed uploads produce active visible files.
      `CREATE TABLE IF NOT EXISTS tal_files (
        id TEXT PRIMARY KEY,
        folder_id TEXT REFERENCES tal_folders(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0,
        current_version_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('active','trashed','purging','missing')),
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        trashed_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS tal_files_folder_state ON tal_files(folder_id, state, updated_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS tal_files_state_updated ON tal_files(state, updated_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS tal_files_state_name ON tal_files(state, name_key ASC, id ASC)`,
      `CREATE INDEX IF NOT EXISTS tal_files_state_fav ON tal_files(state, favorite, updated_at DESC, id DESC)`,

      // Immutable binary versions. Never overwritten; replacements create a new version row.
      `CREATE TABLE IF NOT EXISTS tal_file_versions (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES tal_files(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL CHECK (version_number >= 1),
        object_key TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 1),
        declared_mime TEXT NOT NULL,
        detected_mime TEXT NOT NULL,
        etag TEXT,
        sha256 TEXT,
        state TEXT NOT NULL CHECK (state IN ('ready','missing','purging')),
        created_at TEXT NOT NULL,
        UNIQUE (file_id, id),
        UNIQUE (file_id, version_number)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_versions_file ON tal_file_versions(file_id, version_number DESC)`,
      `CREATE INDEX IF NOT EXISTS tal_file_versions_state ON tal_file_versions(state)`,

      // Durable upload reservations & idempotency ledger.
      `CREATE TABLE IF NOT EXISTS tal_file_uploads (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        target_file_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        replace_file_id TEXT,
        expected_file_revision INTEGER,
        expected_size_bytes INTEGER NOT NULL CHECK (expected_size_bytes >= 1),
        declared_mime TEXT NOT NULL,
        original_name TEXT NOT NULL,
        folder_id TEXT,
        description TEXT NOT NULL DEFAULT '',
        request_extraction INTEGER NOT NULL DEFAULT 0,
        acknowledged_ai_processing INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('reserved','receiving','stored','completed','cancelled','expired','failed')),
        current_attempt_id TEXT,
        reservation_bytes INTEGER NOT NULL DEFAULT 0,
        committed_file_id TEXT,
        committed_version_id TEXT,
        error_code TEXT,
        error_message TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_uploads_state_exp ON tal_file_uploads(state, expires_at)`,

      // Distinct physical R2 attempt keys per transfer attempt with monotonic claim generation fencing.
      `CREATE TABLE IF NOT EXISTS tal_file_upload_attempts (
        id TEXT PRIMARY KEY,
        upload_id TEXT NOT NULL REFERENCES tal_file_uploads(id) ON DELETE CASCADE,
        object_key TEXT NOT NULL UNIQUE,
        claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
        state TEXT NOT NULL CHECK (state IN ('receiving','stored','committed','failed','cancelled','expired')),
        reserved_bytes INTEGER NOT NULL DEFAULT 0,
        observed_bytes INTEGER,
        etag TEXT,
        sha256 TEXT,
        detected_mime TEXT,
        lease_expires_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (upload_id, claim_generation)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_upload_attempts_upload ON tal_file_upload_attempts(upload_id, claim_generation DESC)`,

      // Durable background jobs (extraction, purge, upload cleanup, trash expiration, reconciliation).
      `CREATE TABLE IF NOT EXISTS tal_file_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('extract','purge_file','cleanup_upload','reconcile','expire_trash')),
        target_id TEXT NOT NULL,
        version_id TEXT,
        generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('queued','running','retry_scheduled','completed','failed','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_attempt_at TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TEXT,
        payload TEXT NOT NULL DEFAULT '{}',
        result TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS tal_file_jobs_active_uniq ON tal_file_jobs(kind, target_id, generation) WHERE status IN ('queued','running','retry_scheduled')`,
      `CREATE INDEX IF NOT EXISTS tal_file_jobs_due ON tal_file_jobs(status, next_attempt_at ASC, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS tal_file_jobs_lease ON tal_file_jobs(status, lease_expires_at)`,

      // Derived R2 objects (canonical extracted Markdown) tracked for quota & cleanup.
      `CREATE TABLE IF NOT EXISTS tal_file_derivatives (
        id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL REFERENCES tal_file_versions(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('extracted_markdown')),
        object_key TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('staging','active','purging','deleted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_derivatives_ver ON tal_file_derivatives(version_id, generation)`,

      // Per-version extraction state & active published generation.
      `CREATE TABLE IF NOT EXISTS tal_file_documents (
        version_id TEXT PRIMARY KEY REFERENCES tal_file_versions(id) ON DELETE CASCADE,
        active_generation INTEGER NOT NULL DEFAULT 0,
        pending_generation INTEGER,
        converter TEXT,
        status TEXT NOT NULL CHECK (status IN ('not_processed','queued','processing','retry_scheduled','ready','ready_partial','failed','unsupported','unavailable','cancelled')),
        source_digest TEXT,
        truncated INTEGER NOT NULL DEFAULT 0,
        truncation_reason TEXT,
        diagnostic TEXT,
        indexed_bytes INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        processed_at TEXT,
        updated_at TEXT NOT NULL
      )`,

      // Bounded chunks per extracted version generation. Only published = 1 rows enter FTS5.
      `CREATE TABLE IF NOT EXISTS tal_file_chunks (
        id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL REFERENCES tal_file_versions(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        heading TEXT,
        page_locator TEXT,
        text TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        published INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_chunks_ver_gen ON tal_file_chunks(version_id, generation, ordinal)`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS tal_file_chunks_fts USING fts5(heading, text, content='tal_file_chunks', content_rowid='rowid')`,
      `CREATE TRIGGER IF NOT EXISTS tal_file_chunks_ai AFTER INSERT ON tal_file_chunks WHEN new.published = 1 BEGIN
        INSERT INTO tal_file_chunks_fts(rowid, heading, text) VALUES (new.rowid, coalesce(new.heading, ''), new.text);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_file_chunks_ad AFTER DELETE ON tal_file_chunks WHEN old.published = 1 BEGIN
        INSERT INTO tal_file_chunks_fts(tal_file_chunks_fts, rowid, heading, text) VALUES ('delete', old.rowid, coalesce(old.heading, ''), old.text);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_file_chunks_au_pub AFTER UPDATE OF published, heading, text ON tal_file_chunks WHEN old.published = 0 AND new.published = 1 BEGIN
        INSERT INTO tal_file_chunks_fts(rowid, heading, text) VALUES (new.rowid, coalesce(new.heading, ''), new.text);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_file_chunks_au_unpub AFTER UPDATE OF published, heading, text ON tal_file_chunks WHEN old.published = 1 AND new.published = 0 BEGIN
        INSERT INTO tal_file_chunks_fts(tal_file_chunks_fts, rowid, heading, text) VALUES ('delete', old.rowid, coalesce(old.heading, ''), old.text);
      END`,
      `CREATE TRIGGER IF NOT EXISTS tal_file_chunks_au_mod AFTER UPDATE OF heading, text ON tal_file_chunks WHEN old.published = 1 AND new.published = 1 BEGIN
        INSERT INTO tal_file_chunks_fts(tal_file_chunks_fts, rowid, heading, text) VALUES ('delete', old.rowid, coalesce(old.heading, ''), old.text);
        INSERT INTO tal_file_chunks_fts(rowid, heading, text) VALUES (new.rowid, coalesce(new.heading, ''), new.text);
      END`,

      // Singleton usage & reconciliation ledger.
      `CREATE TABLE IF NOT EXISTS tal_file_usage (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        committed_bytes INTEGER NOT NULL DEFAULT 0,
        reserved_bytes INTEGER NOT NULL DEFAULT 0,
        cleanup_bytes INTEGER NOT NULL DEFAULT 0,
        derivative_bytes INTEGER NOT NULL DEFAULT 0,
        indexed_bytes INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL DEFAULT 0,
        version_count INTEGER NOT NULL DEFAULT 0,
        last_storage_ok_at TEXT,
        last_reconcile_at TEXT,
        reconcile_cursor TEXT,
        orphan_count INTEGER NOT NULL DEFAULT 0,
        missing_count INTEGER NOT NULL DEFAULT 0,
        degraded INTEGER NOT NULL DEFAULT 0
      )`,
      `INSERT OR IGNORE INTO tal_file_usage (id) VALUES (1)`,

      // Daily UTC operation & upload volume estimates.
      `CREATE TABLE IF NOT EXISTS tal_file_ops_daily (
        day TEXT PRIMARY KEY,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        class_a_ops INTEGER NOT NULL DEFAULT 0,
        class_b_ops INTEGER NOT NULL DEFAULT 0,
        processing_jobs INTEGER NOT NULL DEFAULT 0
      )`,

      // Durable physical object deletion intents & tombstones (never delete winner keys).
      `CREATE TABLE IF NOT EXISTS tal_file_cleanup_queue (
        object_key TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_cleanup_due ON tal_file_cleanup_queue(next_attempt_at ASC)`,

      // Bounded export pins preventing purge from deleting objects mid-export.
      `CREATE TABLE IF NOT EXISTS tal_file_export_pins (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL,
        version_id TEXT NOT NULL REFERENCES tal_file_versions(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_export_pins_ver ON tal_file_export_pins(version_id, expires_at)`,
      `CREATE INDEX IF NOT EXISTS tal_file_export_pins_exp ON tal_file_export_pins(expires_at)`,

      // Typed junction tables with FK cascades on parent removal (never deletes files).
      `CREATE TABLE IF NOT EXISTS tal_task_files (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tal_tasks(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES tal_files(id) ON DELETE CASCADE,
        version_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, file_id),
        FOREIGN KEY (file_id, version_id) REFERENCES tal_file_versions(file_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_task_files_file ON tal_task_files(file_id, created_at DESC)`,

      `CREATE TABLE IF NOT EXISTS tal_project_files (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES tal_projects(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES tal_files(id) ON DELETE CASCADE,
        version_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (project_id, file_id),
        FOREIGN KEY (file_id, version_id) REFERENCES tal_file_versions(file_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_project_files_file ON tal_project_files(file_id, created_at DESC)`,

      `CREATE TABLE IF NOT EXISTS tal_note_files (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES tal_notes(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES tal_files(id) ON DELETE CASCADE,
        version_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (note_id, file_id),
        FOREIGN KEY (file_id, version_id) REFERENCES tal_file_versions(file_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_note_files_file ON tal_note_files(file_id, created_at DESC)`,

      // Chat message attachments: always pinned to an immutable version when live; anonymized on purge.
      `CREATE TABLE IF NOT EXISTS tal_message_files (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES tal_messages(id) ON DELETE CASCADE,
        file_id TEXT REFERENCES tal_files(id) ON DELETE SET NULL,
        version_id TEXT,
        unavailable INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (file_id, version_id) REFERENCES tal_file_versions(file_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_message_files_msg ON tal_message_files(message_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS tal_message_files_file ON tal_message_files(file_id, created_at DESC)`,

      // Validated document citations per assistant message; anonymized on purge.
      `CREATE TABLE IF NOT EXISTS tal_message_citations (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES tal_messages(id) ON DELETE CASCADE,
        citation_key TEXT NOT NULL,
        file_id TEXT REFERENCES tal_files(id) ON DELETE SET NULL,
        version_id TEXT,
        chunk_id TEXT,
        heading TEXT,
        page_locator TEXT,
        generation INTEGER NOT NULL DEFAULT 1,
        unavailable INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (file_id, version_id) REFERENCES tal_file_versions(file_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_message_citations_msg ON tal_message_citations(message_id, citation_key)`,
      `CREATE INDEX IF NOT EXISTS tal_message_citations_file ON tal_message_citations(file_id)`,

      // Extend export snapshot invalidation to file catalog and typed links.
      ...["folders", "files", "file_versions", "task_files", "project_files", "note_files", "message_files"].flatMap((table) =>
        ["INSERT", "UPDATE", "DELETE"].map(
          (op) => `CREATE TRIGGER IF NOT EXISTS tal_export_${table}_${op} AFTER ${op} ON tal_${table}
            BEGIN DELETE FROM tal_export_snapshot WHERE id = 1; END`,
        ),
      ),
    ],
  },
  {
    version: 21,
    name: "durable conversation document privacy, exact quota reservations, restore attempts, processing attempt fencing and reconciliation cursors",
    statements: [
      // Durable conversation-level document privacy state (monotonically set once protected document content/metadata enters context).
      `ALTER TABLE tal_conversations ADD COLUMN doc_protected INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE tal_conversations ADD COLUMN doc_protected_at TEXT`,
      `ALTER TABLE tal_conversations ADD COLUMN doc_protected_reason TEXT`,

      // Atomic file/version count reservations & independent reconciliation cursors for versions and derivatives.
      `ALTER TABLE tal_file_usage ADD COLUMN reserved_files INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE tal_file_usage ADD COLUMN reserved_versions INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE tal_file_usage ADD COLUMN reconcile_version_cursor TEXT`,
      `ALTER TABLE tal_file_usage ADD COLUMN reconcile_derivative_cursor TEXT`,

      // Durable backup binary restore attempts with unique keys, claim generation fencing, leases, and quota reservations.
      `CREATE TABLE IF NOT EXISTS tal_file_restore_attempts (
        id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL REFERENCES tal_file_versions(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES tal_files(id) ON DELETE CASCADE,
        object_key TEXT NOT NULL UNIQUE,
        claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
        state TEXT NOT NULL CHECK (state IN ('reserved','receiving','stored','committed','failed','cancelled','expired')),
        reserved_bytes INTEGER NOT NULL DEFAULT 0,
        observed_bytes INTEGER,
        etag TEXT,
        sha256 TEXT,
        detected_mime TEXT,
        lease_expires_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (version_id, claim_generation)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_restore_attempts_ver ON tal_file_restore_attempts(version_id, state, lease_expires_at)`,
      `CREATE INDEX IF NOT EXISTS tal_file_restore_attempts_exp ON tal_file_restore_attempts(state, lease_expires_at)`,

      // Attempt-scoped fencing for document derivatives and staged chunks.
      `ALTER TABLE tal_file_derivatives ADD COLUMN attempt_token TEXT`,
      `ALTER TABLE tal_file_chunks ADD COLUMN attempt_token TEXT`,
      `CREATE INDEX IF NOT EXISTS tal_file_chunks_ver_gen_att ON tal_file_chunks(version_id, generation, attempt_token)`,

      // Monotonic generation & active attempt ownership fencing on tal_file_documents.
      `ALTER TABLE tal_file_documents ADD COLUMN last_generation INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE tal_file_documents ADD COLUMN active_attempt_token TEXT`,

      // Explicit section/chunk locator distinct from verified page numbers on citations.
      `ALTER TABLE tal_message_citations ADD COLUMN chunk_locator TEXT`,
    ],
    after(db) {
      const ts = new Date().toISOString();
      db.run(
        `UPDATE tal_file_documents
         SET last_generation = max(last_generation, active_generation, coalesce(pending_generation, 0))`,
      );
      // Conservatively backfill doc_protected on conversations that already consumed files/citations or file tools.
      db.run(
        `UPDATE tal_conversations
         SET doc_protected = 1,
             doc_protected_at = coalesce(doc_protected_at, ?),
             doc_protected_reason = coalesce(doc_protected_reason, 'migration_backfill')
         WHERE doc_protected = 0 AND (
           id IN (SELECT DISTINCT m.conversation_id FROM tal_messages m JOIN tal_message_files mf ON mf.message_id = m.id)
           OR id IN (SELECT DISTINCT m.conversation_id FROM tal_messages m JOIN tal_message_citations mc ON mc.message_id = m.id)
           OR id IN (
             SELECT DISTINCT conversation_id FROM tal_messages
             WHERE tools LIKE '%"search_document_content"%'
                OR tools LIKE '%"read_document_excerpt"%'
                OR tools LIKE '%"search_files"%'
                OR tools LIKE '%"get_file_info"%'
           )
         )`,
        ts,
      );

      // Recompute usage ledger with exact semantics (committed_bytes = ready versions only; active upload reservations counted).
      db.run(`INSERT OR IGNORE INTO tal_file_usage (id) VALUES (1)`);
      const committed =
        db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_versions WHERE state = 'ready'`)?.b ?? 0;
      const versionCount =
        db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state IN ('ready','missing')`)?.c ?? 0;
      const fileCount =
        db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_files WHERE state IN ('active','trashed','missing')`)?.c ?? 0;
      const reserved =
        db.one<{ b: number | null; f: number; v: number }>(
          `SELECT sum(reservation_bytes) AS b,
                  sum(CASE WHEN replace_file_id IS NULL THEN 1 ELSE 0 END) AS f,
                  count(*) AS v
           FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored')`,
        ) ?? { b: 0, f: 0, v: 0 };
      const cleanup = db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_cleanup_queue`)?.b ?? 0;
      const derivatives =
        db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_derivatives WHERE state IN ('staging','active')`)?.b ?? 0;
      const indexed =
        db.one<{ b: number | null }>(`SELECT sum(byte_length) AS b FROM tal_file_chunks WHERE published = 1`)?.b ?? 0;
      const missing = db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state = 'missing'`)?.c ?? 0;

      db.run(
        `UPDATE tal_file_usage
         SET committed_bytes = ?, reserved_bytes = ?, reserved_files = ?, reserved_versions = ?,
             cleanup_bytes = ?, derivative_bytes = ?, indexed_bytes = ?,
             file_count = ?, version_count = ?, missing_count = ?
         WHERE id = 1`,
        committed,
        reserved.b ?? 0,
        reserved.f ?? 0,
        reserved.v ?? 0,
        cleanup,
        derivatives,
        indexed,
        fileCount,
        versionCount,
        missing,
      );
    },
  },
  {
    version: 22,
    name: "defer restored current versions across backup parts and binary transfers",
    statements: [
      // The version may arrive in a later workspace part, so only the file exists at staging time.
      `CREATE TABLE IF NOT EXISTS tal_file_restore_targets (
        file_id TEXT PRIMARY KEY REFERENCES tal_files(id) ON DELETE CASCADE,
        version_id TEXT NOT NULL,
        file_revision INTEGER NOT NULL
      )`,
    ],
    after(db) {
      // v21 assigned local R2 paths even to metadata imported without a bucket.
      // Repair already-queued placeholders only when no transfer ever owned the key.
      const placeholders = db.all<{ file_id: string; object_key: string }>(
        `SELECT v.file_id, v.object_key FROM tal_file_cleanup_queue q
         JOIN tal_file_versions v ON v.object_key = q.object_key
         WHERE q.reason = 'purge_file' AND v.state = 'purging' AND v.etag IS NULL
           AND v.object_key LIKE 'talorys/local/originals/%'
           AND NOT EXISTS (SELECT 1 FROM tal_file_upload_attempts a WHERE a.object_key = v.object_key)
           AND NOT EXISTS (SELECT 1 FROM tal_file_restore_attempts a WHERE a.object_key = v.object_key)`,
      );
      if (!placeholders.length) return;
      for (const row of placeholders) {
        db.run("DELETE FROM tal_file_cleanup_queue WHERE object_key = ?", row.object_key);
      }
      db.run(`UPDATE tal_file_usage SET cleanup_bytes = (
        SELECT coalesce(sum(size_bytes), 0) FROM tal_file_cleanup_queue
      ) WHERE id = 1`);
      const ts = new Date().toISOString();
      for (const fileId of new Set(placeholders.map((row) => row.file_id))) {
        db.run(
          `UPDATE tal_file_jobs SET status = 'queued', attempts = 0, next_attempt_at = ?, updated_at = ?,
             finished_at = NULL, error_message = NULL, error_code = NULL
           WHERE rowid = (SELECT max(rowid) FROM tal_file_jobs WHERE kind = 'purge_file' AND target_id = ?)
             AND status IN ('failed','retry_scheduled')`,
          ts, ts, fileId,
        );
      }
    },
  },
  {
    version: 23,
    name: "bounded multipart files backup export and staged import sessions",
    statements: [
      // Dedicated monotonic epoch invalidated ONLY by Files catalog mutations so unrelated
      // chat/task writes do not interrupt long-running Files metadata exports, while any
      // concurrent file/folder/version/link change is detected atomically across export parts.
      `CREATE TABLE IF NOT EXISTS tal_file_catalog_epoch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        epoch INTEGER NOT NULL DEFAULT 1
      )`,
      `INSERT OR IGNORE INTO tal_file_catalog_epoch (id, epoch) VALUES (1, 1)`,
      ...["folders", "files", "file_versions", "task_files", "project_files", "note_files", "message_files"].flatMap((table) =>
        ["INSERT", "UPDATE", "DELETE"].map(
          (op) => `CREATE TRIGGER IF NOT EXISTS tal_file_epoch_${table}_${op} AFTER ${op} ON tal_${table}
            BEGIN UPDATE tal_file_catalog_epoch SET epoch = epoch + 1 WHERE id = 1; END`,
        ),
      ),

      // Durable cursor-based multipart Files backup export sessions.
      `CREATE TABLE IF NOT EXISTS tal_file_export_sessions (
        snapshot_id TEXT PRIMARY KEY,
        pin_id TEXT,
        metadata_only INTEGER NOT NULL DEFAULT 0,
        part_max_bytes INTEGER NOT NULL,
        catalog_epoch INTEGER NOT NULL,
        exported_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','completed','cancelled','expired','invalidated')),
        totals_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_export_sessions_exp ON tal_file_export_sessions(status, expires_at)`,

      // Durable resumable staged multipart Files backup import sessions.
      `CREATE TABLE IF NOT EXISTS tal_file_import_sessions (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        metadata_only INTEGER NOT NULL DEFAULT 0,
        total_parts INTEGER NOT NULL CHECK (total_parts >= 1),
        index_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('staging','committed','cancelled','expired','failed')),
        summary_json TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_import_sessions_snap ON tal_file_import_sessions(snapshot_id, status)`,
      `CREATE INDEX IF NOT EXISTS tal_file_import_sessions_exp ON tal_file_import_sessions(status, expires_at)`,

      `CREATE TABLE IF NOT EXISTS tal_file_import_parts (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        part_index INTEGER NOT NULL CHECK (part_index >= 1),
        part_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        records_sha256 TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        folder_count INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL DEFAULT 0,
        version_count INTEGER NOT NULL DEFAULT 0,
        link_count INTEGER NOT NULL DEFAULT 0,
        uploaded_at TEXT NOT NULL,
        PRIMARY KEY (session_id, part_index)
      )`,

      // Isolated staging tables: incomplete or invalid multipart imports NEVER touch live catalog tables.
      `CREATE TABLE IF NOT EXISTS tal_file_import_folders (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        parent_id TEXT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,

      `CREATE TABLE IF NOT EXISTS tal_file_import_files (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        folder_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0,
        current_version_id TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        trashed_at TEXT,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_import_files_curver ON tal_file_import_files(session_id, current_version_id)`,

      `CREATE TABLE IF NOT EXISTS tal_file_import_versions (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        file_id TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        declared_mime TEXT NOT NULL,
        detected_mime TEXT NOT NULL,
        sha256 TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, id),
        UNIQUE (session_id, file_id, version_number)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_import_versions_file ON tal_file_import_versions(session_id, file_id)`,

      `CREATE TABLE IF NOT EXISTS tal_file_import_links (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS tal_file_import_links_file ON tal_file_import_links(session_id, file_id)`,

      // Paginated awaiting binary list retained after session commit so clients can stream 20,000+ versions in bounded pages.
      `CREATE TABLE IF NOT EXISTS tal_file_import_pending (
        session_id TEXT NOT NULL REFERENCES tal_file_import_sessions(id) ON DELETE CASCADE,
        version_id TEXT NOT NULL,
        unverified INTEGER NOT NULL DEFAULT 0,
        source_missing INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, version_id)
      )`,
    ],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/**
 * Applies pending migrations. Each migration runs in its own transaction
 * together with the version bump, so a failure leaves the previous version intact.
 */
export function migrate(db: Database, migrations: Migration[] = MIGRATIONS): number {
  db.run(`CREATE TABLE IF NOT EXISTS tal_schema (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const current = db.one<{ version: number }>(`SELECT version FROM tal_schema WHERE id = 1`)?.version ?? 0;
  let version = current;
  for (const m of migrations) {
    if (m.version <= version) continue;
    db.transaction(() => {
      for (const statement of m.statements) {
        const addColumn = statement.match(/^ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)\b/i);
        if (addColumn) {
          const columns = db.all<{ name: string }>(`PRAGMA table_info(${addColumn[1]})`);
          // An interrupted older release may have added the column without recording the version.
          // Keep that column and its data, then apply the rest of the migration.
          if (columns.some((column) => column.name === addColumn[2])) continue;
        }
        db.run(statement);
      }
      m.after?.(db);
      db.run(
        `INSERT INTO tal_schema (id, version, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
        m.version,
        new Date().toISOString(),
      );
    });
    version = m.version;
  }
  return version;
}

export function schemaVersion(db: Database): number {
  return db.one<{ version: number }>(`SELECT version FROM tal_schema WHERE id = 1`)?.version ?? 0;
}
