# Architecture

## Components

| Component | Location | Runs on |
| --- | --- | --- |
| Web app (React, Vite, Tailwind, TanStack Query, React Router) | `apps/web/src` | Cloudflare Pages (static) |
| API proxy | `apps/web/functions/api/[[path]].ts` | Pages Function |
| Agent Worker (Hono API + `TalorysAgent`) | `apps/agent/src` | Cloudflare Workers + Durable Objects |
| Private file storage *(optional)* | `apps/agent/src/files` | Cloudflare R2 Standard via optional Worker `FILES` binding |
| Shared schemas, recurrence, crypto | `packages/shared` | Bundled into all of the above |
| Installer | `packages/create-talorys` | The owner's machine (Node.js) |

## Request flow

1. The browser loads static assets from `https://<project>.pages.dev`.
2. Calls to `/api/*` (same origin, cookie auth) invoke the Pages Function.
3. The function forwards the **original request** to `env.AGENT.fetch(request)` —
   a service binding to the private Worker. URL, method, headers and body are
   preserved, so the Worker can validate `Origin`. Responses (including SSE
   streams) are returned without buffering.
4. The Worker forwards `/api/*` to `getAgentByName(env.TalorysAgent, "personal-agent")`.
   The instance name is fixed server-side; clients cannot address other agents.
   WebSocket upgrades are refused (the app uses HTTP + SSE only).
5. `TalorysAgent.onRequest` runs the Hono app next to its SQLite database.

## TalorysAgent

`apps/agent/src/agent/talorys-agent.ts` extends the Agents SDK `Agent` class.

- **Storage**: Durable Object SQLite via `ctx.storage.sql`, wrapped by
  `db/database.ts` and per-entity repositories in `db/repositories/`. Talorys
  tables are prefixed `tal_` and never touch the SDK's `cf_agents_*` tables.
- **Migrations**: `db/migrations.ts` — versioned, append-only, each applied in a
  transaction with its version bump. Run lazily on first use after every deploy.
  An additive column left behind by an interrupted earlier upgrade is recognized
  and preserved, allowing the remaining statements and version bump to complete.
- **Full-text search**: FTS5 external-content indexes for memories and notes,
  kept in sync with triggers. Tasks and conversations use escaped `LIKE`.
- **Scheduling**: an enabled automation has at most one authoritative one-shot
  SDK job. SQLite holds the intended time even when the SDK is unavailable.
  A single [recurring SDK callback](https://developers.cloudflare.com/agents/agent-class/schedule-tasks/)
  checks for missing registrations while any automation is enabled.
- **Agent turns**: `agent/runner.ts` builds context via `agent/context-budget.ts`
  (system prompt, relevant memories, running summary, bounded retry receipts,
  built-in and external tool schemas, reserved tool-result capacity, and recent
  history within the estimated token budget), calls the provider with tools,
  streams events, settles in-flight tool executions, persists the result, and
  records usage.
  Every accepted turn has a durable record (`tal_chat_turns`) keyed by its owner
  message. Completed local mutations and approval/plan proposals have durable
  execution receipts (`tal_chat_tool_runs`), with synchronous local SQLite writes
  committing atomically alongside their receipts. On all terminal paths
  (completion, cancellation, timeout, or provider error), `ToolExecutor.seal()`
  blocks any late provider callback from dispatching additional mutations and
  `ToolExecutor.settle()` waits within a bounded settlement window capped by the
  turn deadline. Outstanding async tools that do not finish in time preserve
  their durable unresolved claim (`outcome = NULL`) instead of clearing receipts
  early, and late settlements reconcile strictly into their matching assistant
  message id without overwriting newer retries, recreating deleted conversations
  or metadata, or leaving proposals created during cancellation active. On Retry,
  matching calls reuse their receipts. A changed call to a previously used write
  tool, or an uncertain interrupted mutation, requires a fresh owner request
  before more writes can run.
  When retrying a legacy failed reply that predates execution receipts and shows
  evidence of a completed, active, or ambiguous mutation or external operation,
  Talorys persists a turn-level uncertainty record (`tal_chat_turn_uncertainty`)
  atomically inside the same SQLite transaction that replaces the previous reply.
  That uncertainty marker and its tool evidence survive repeated retries,
  cancellations, timeouts, and Durable Object restarts until the owner sends a
  fresh message or deletes the message/conversation.
  Startup (`recoverInterruptedTurns` and `PendingActionRepository.recoverInterrupted`)
  turns interrupted executions into recoverable error replies — preserving saved
  partial text, durable receipts, and legacy uncertainty evidence — and never
  executes tools automatically. A stopped turn withdraws unconfirmed proposals.
  When a completed turn produces no text, `agent/fallback.ts` generates a
  deterministic fallback message from the actual persisted approval, task-plan,
  and execution receipt states rather than stale provider events.
  The browser stream can close while the agent finishes its cancellation
  bookkeeping. Interactive and scheduled AI turns have a two-minute cancellation
  deadline.
  Memories come from keyword recall (`agent/memory.ts`) or, when enabled,
  semantic recall (`semantic/`), then are labelled current / unsure / past and
  kept within a token budget of 20% of the context limit (max 1,500 tokens).
  External services without idempotency guarantees cannot be made strictly
  exactly-once: an interrupted external call is recorded as uncertain rather than
  automatically retried.

## Automation recovery

The Agent owns the physical Durable Object alarm. Talorys uses the public
Agents scheduler for automation one-shots, the recovery interval and the
separate event dispatcher. Application code never sets or deletes that alarm
directly.

1. Before registering a one-shot, install or reuse a single five-minute
   `scheduleEvery` callback. At startup, check every enabled automation.
   Regular ticks inspect only missing, overdue or interrupted entries. The
   next idle tick cancels the interval if there are no enabled automations.
2. After execution, commit the run receipt and the next wall-clock slot (or
   one-off completion) in one synchronous transaction. An enabled row with
   a slot and no schedule ID needs registration. Each failed registration
   stores a one-minute cooldown in internal settings so a restart or overlapping
   tick won't immediately repeat it. Recovery works on up to four rows at once.
   These timestamps are excluded from v1 backups.
3. Keep the intended slot through retries. A missed slot less than 24 hours
   old gets one catch-up registration. Older slots advance from the current
   time. Interrupted runs are recorded as errors and may be caught up.
   A crash after an external action but before recording its result can
   still repeat that action.
4. A pause, deletion, new slot or accepted callback invalidates pending SDK
   operations synchronously. After an await, only the current operation can
   attach a job to its still-enabled row. An obsolete job is cancelled on a
   best-effort basis. Its callback cannot run without the exact stored ID.
   A manual execution records its result without taking over scheduling.

If the SDK cannot install the interval, one resident timer retries installation
after five seconds, doubling to a five-minute cap. It also checks pending
registrations. This timer is temporary and is lost on eviction. The next
startup reinstalls the interval and reads pending work from SQLite. If no
durable wakeup can be registered and the object stops running, recovery
requires a later request or another SDK wakeup. Persistent storage or alarm
outages can delay delivery beyond the catch-up limit.

The local Workers tests drive the installed SDK alarm loop and use controlled
scheduler failures and clock changes. A fresh service over the same SQLite
state simulates a restart. These tests do not certify production eviction,
alarm timing or availability during a Cloudflare outage.

## Notes and backups

The editor sends the last acknowledged `revision` as `expected_revision` on
each queued PATCH. Note revisions come from a persisted monotonic SQLite
allocator (`tal_note_revision_seq`, migration 17) rather than per-row counters,
so deleting and restoring a note from a backup never reuses a previous revision.
The repository checks the revision before checking the
project association. A stale write returns HTTP 409 and the current note,
even after another session deletes its project or restores a deleted note from backup.
Unresolved drafts suspend
autosave and remain protected by the unload warning across internal navigation.
Restore uses the revision shown during recovery. A second change prompts a
new conflict. Drafts remain in tab memory and sign-out clears them. Older
API clients can still omit the precondition. Note lists apply project and
search filters before pagination, with the note ID breaking sort ties.

The raw export streams one JSON document. Settings requests
`GET /api/export?parts=1` and receives newline-delimited JSON. Each file is
a complete v1 backup within the import byte limit. Parent rows precede their
dependents, including replacement memories. A final `true` line releases
the downloads. A final `null` signals an indivisible record. A missing
marker invalidates the entire set.

SQLite triggers clear a shared snapshot token on changes to exported tables.
The Worker checks the token before reading each chunk and aborts a changed
snapshot. The browser assembles blobs incrementally and retains them until
the owner leaves Settings or starts another download.

## Today overview

`GET /api/today` is served by `services/today.ts` from the existing task, project,
settings and automation repositories. It performs no model inference and writes
no user data. The response uses the shared `TodayOverview` schema in
`packages/shared/src/today.ts` and contains exact SQL task counts plus bounded
detail lists: three focus tasks, five overdue tasks, eight tasks due today, five
upcoming tasks, three active projects and four enabled automations. This keeps
page loads predictable without reading conversation history or an entire table.

The owner's configured timezone determines the greeting, local date, task buckets
and displayed automation occurrences. Recurrence and daylight-saving handling use
the existing shared scheduler; Today does not create or fire schedules. Focus
sorting is deterministic: urgency bucket, explicit priority, due time,
in-progress status, then creation time. Project activity reports open, overdue
and due-soon task counts rather than inferred completion percentages.

Suggested next steps are deterministic intents. Review links use existing task
and project filters; planning links pre-fill Chat without sending a message. Any
resulting plan still uses the existing task-plan review and confirmation flow.
The dashboard and all its task actions remain available when Workers AI is
unavailable or its daily budget is exhausted.

## Memory history

`apps/agent/src/memory/` — see [memory-history.md](memory-history.md) for the
user-facing description.

| Module | Responsibility |
| --- | --- |
| `conflict.ts` | Deterministic relationship rules; optional Clef (Workers AI decision model) check: request, response validation, decision |
| `lifecycle.ts` | Supersede / status changes / history / review resolution; cycle prevention; stated-date extraction |
| `intent.ts` | Detects questions about the past |
| `service.ts` | `MemoryHistoryService`: write paths, conflict pipeline, complete deletion (incl. semantic vectors), prompt labels |

Write paths (`POST/PATCH /api/memories`, `/correct`, the `remember` and
`update_memory` tools) save the memory first, then run conflict detection. It
never runs per chat message and uses no AI unless the owner enables the
AI conflict check. Then rule hits and semantically similar memories
(`semantic/neighbors.ts`) only nominate, and one Clef call per save decides. Both recall paths leave past (`historical`) memories out unless
the question is about the past; then earlier versions of the recalled facts are
added.

## AI provider abstraction

`ai/provider.ts` defines `AIProvider` (`generate`, `stream`, `generateWithTools`).

- `CloudflareWorkersAIProvider` (`ai/workers-ai.ts`) uses the AI SDK with the
  official `workers-ai-provider`. Reasoning ("thinking") is disabled to save
  Neurons. On the final allowed step, or once the tool budget is spent,
  `toolChoice: "none"` forces a text answer.
- `MockAIProvider` (`ai/mock.ts`) is deterministic, used for local development,
  tests and the opt-in Demo mode. It routes simple intents through the real tool
  pipeline.

Adding a provider (OpenRouter, Gemini, …) means implementing `AIProvider` and
selecting it in `TalorysAgent.aiProvider()`.

Usage is additive per model step, including summaries and memory
inference. Input and output tokens each preserve provider-reported values when
present (including zero); missing directions use a separate fallback estimate.
Embedding calls are metered too, but do not consume the chat-model request cap.
Every semantic embedder is wrapped in `MeteredEmbedder`, so each call is recorded
whichever code path makes it. Mock calls carry estimated tokens and are nonbillable.

One rule covers failures: every model call that reached the binding is metered,
whether it finished, failed or was aborted. Received counts are kept and missing
directions are estimated. This applies alike to chat steps, summaries, scheduled
runs, Clef memory checks and embeddings. A call rejected before inference may be
over-counted this way; the totals are estimates, and under-counting a call that
did run would be worse.

The Workers AI adapter observes raw response usage before SDK normalization,
which otherwise turns missing counts into zero. Streaming usage is emitted per
step, not from cumulative turn totals, and before an error is rethrown, so steps
that end in an error, break off mid-stream or fail outright are recorded too.
Interrupted steps retain received counts and estimate missing directions from the
actual SDK-built request and the larger of the output the SDK surfaced and the raw
text seen in the binding's response. A failed `generate()` attaches its usage to
the error for the caller to record. Generation beyond the observed stream cannot
be measured.

The SSE usage observer declares `eventsource-parser` directly instead of relying
on an SDK's transitive dependency.
Its native buffer limit bounds pending event data, not heartbeat traffic.
Oversized incomplete events stop usage observation without aborting inference.

Local Neuron and USD estimates use a static model-specific published rate table
at record time and persist the result rather than repricing history. Unknown
models are counted as unpriced; mixed coverage is a partial subtotal, never an
exact bill. Legacy mixed chat tokens retain unknown model/provenance and are
excluded from pricing. Historical embedding estimates join them in the legacy
bucket (unknown model and provenance, unpriced) rather than counting as current
estimates or unpriced calls. Cached input receives
a separate rate only when both its count and that model's cached rate are known.
With no priced billable calls, estimates are unavailable, not zero.
The UI exposes the pricing date and source. Accounting needs no account
credentials or additional network requests, excludes account-wide usage and
free allowances, and does not measure Cloudflare's remaining quota.

## Tools

Tools live in `apps/agent/src/tools/` and are registered in `tools/index.ts`.
Each has a unique name, description, Zod input schema, permission
(`read` | `write` | `destructive`), per-turn cap, UI label and typed result.
`ToolExecutor` enforces validation, the global call budget, per-tool caps,
duplicate-call (loop) detection, owner approval for destructive actions
(bound to a hash of the target as it was proposed), and read-only access for
scheduled runs. Tools only use the service layer — no
shell, code execution, network or credentials.

Tools from remote MCP servers (`apps/agent/src/mcp/`) are adapted into the
same `ToolDefinition` shape and appended after the built-in (or semantic)
tools, so they can never shadow one; built-in names may not start with the
reserved `mcp_` prefix. The owner enables tools per server. A tool set to run
without asking becomes a `read` tool; every other enabled tool becomes a
`destructive` one whose `commit` makes the call after approval, with the
approval bound to a hash of the server and tool permission state. Their JSON
Schema inputs are converted to Zod (`z.fromJSONSchema`), so validation, the
call budget, per-tool caps and duplicate detection all apply. External tools
carry an `external` marker and `ToolExecutor` never offers them outside chat.
`McpService` keeps configuration and the last discovered catalog in SQLite
(`tal_mcp_servers`, `tal_mcp_tools`, migration 12) and opens Streamable HTTP
sessions on demand with the official MCP client through a guarded `fetch`
(origin lock, credential injection, no redirects, size limits). OAuth servers
use the SDK's OAuth client through `TalorysOAuthProvider` (`mcp/oauth.ts`),
whose state lives encrypted in the server's `credential` column; the
authorization server's origin is admitted by the same guard after the endpoint
and DNS checks. The browser returns to the SPA page `/settings/mcp-oauth`, which
posts the code and state to `POST /api/mcp/oauth/callback`. It does not use
the Agents SDK's `MCPClientManager`, which would store connection headers in
plain text and reconnect servers on wake outside those checks. See
[mcp.md](mcp.md).

`propose_task_plan` (a `write` tool, so never offered to scheduled runs, once per
turn) is neither immediate nor destructive in effect: it validates the model's
proposal with the shared Zod schema (`packages/shared/src/plans.ts`), drops
duplicate tasks, resolves the project and stores a draft in
`tal_task_plan_drafts` through `TaskPlanService`. It creates no tasks. The draft
travels on the chat message's tool activity (`ToolActivity.plan`) and is
refreshed from the table whenever a conversation is read, so the card survives
reloads. The owner edits (`PATCH /api/conversations/:cid/task-plans/:id`),
confirms (`POST …/confirm`) or cancels (`POST …/cancel`); each call names the
conversation and the revision the owner saw. Confirmation re-validates the final
plan, claims the draft with a conditional update and creates the project and
tasks in the same SQLite transaction, so it is atomic and runs at most once; a
repeated call returns the first result. No model call is made for editing or
confirming. A turn the owner stops withdraws any plan it proposed.

## Data model

`tal_settings`, `tal_conversations`, `tal_messages`, `tal_memories`,
`tal_projects`, `tal_tasks`, `tal_notes`, `tal_automations`,
`tal_automation_runs`, `tal_notifications`, `tal_activity`, `tal_sessions`,
`tal_login_attempts`, `tal_usage_daily`, `tal_model_usage_daily`,
`tal_memory_reviews`, `tal_push_subscriptions`, `tal_event_sources`,
`tal_events`, `tal_event_rules`, `tal_event_action_runs`, `tal_event_dedup`,
`tal_event_daily_counts`, Files tables (`tal_file_revision_seq`,
`tal_folders`, `tal_files`, `tal_file_versions`, `tal_file_uploads`,
`tal_file_upload_attempts`, `tal_file_jobs`, `tal_file_derivatives`,
`tal_file_documents`, `tal_file_chunks`, `tal_file_chunks_fts`,
`tal_file_usage`, `tal_file_ops_daily`, `tal_file_cleanup_queue`,
`tal_file_export_pins`, `tal_task_files`, `tal_project_files`,
`tal_note_files`, `tal_message_files`, `tal_message_citations`), plus FTS tables. Migration 3
added `tal_messages.source` (chat or import); migration 4 added memory lifecycle
columns (`status`, `superseded_by`, `valid_from`, `valid_until`) and the
`tal_memory_reviews` table; existing memories default to `active`. Migration 5
added approval binding columns to `tal_pending_actions` (`target_version`,
`payload`, `preview`); migration 6 added `tal_push_subscriptions` for Web Push devices.
Migration 7 adds per-day, per-model provenance and persisted price estimates,
leaving legacy chat tokens untouched. Existing semantic embedding counters are
copied into its legacy token bucket without creating semantic tables when the
feature has never been enabled. Migrations 8–10 add remote access tokens and
their counters; migration 11 adds `tal_task_plan_drafts` for proposed task plans;
migration 12 adds remote MCP server and tool tables; migration 13 adds the Event Ingestion Pipeline tables (`tal_event_sources`,
`tal_events`, `tal_event_rules`, `tal_event_action_runs`, `tal_event_dedup`,
`tal_event_daily_counts`). Migration 14 adds `tal_tasks.completion_version`;
migration 15 adds `tal_notes.revision` and project-ordered note indexing;
migration 16 adds `tal_export_snapshot` and source-write invalidation triggers;
migration 17 adds `tal_note_revision_seq` for globally monotonic note revisions;
migration 18 adds `tal_pending_actions.claimed_at`, `tal_conversations.summary_upto_id`,
`tal_chat_tool_runs`, and `tal_chat_turns` for durable chat execution and approval claims;
migration 19 adds `tal_chat_turn_uncertainty` for durable legacy retry protection,
`tal_conversations.summary_upto_offset` for resumable Unicode-safe summary cursors,
and `tal_mcp_servers.auth_generation` for OAuth authorization identity binding (conservatively
invalidating unclaimed pre-migration pending MCP approvals);
migration 20 adds the Files & Connected Workspace schema (folders, immutable file
versions, durable 3-step upload sessions/attempts, background jobs/cleanup queue, bounded
extracted document chunks + FTS5 index, usage/ops ledgers, export pins, and typed
task/project/note/message file link tables) with export snapshot invalidation triggers;
migration 21 hardens Files with strictly additive columns and tables: conversation-level
`doc_protected` privacy flags (with conservative backfill), `tal_file_restore_attempts`
for durable binary restore tracking, `reserved_files` / `reserved_versions` and
`reconcile_version_cursor` / `reconcile_derivative_cursor` on `tal_file_usage` (with exact
ledger recomputation), monotonic `last_generation` + `active_attempt_token` / `attempt_token`
lease fencing on document extraction artifacts, and `chunk_locator` on `tal_message_citations`.
Migration 22 adds `tal_file_restore_targets` to track the intended current version across
workspace backup parts and binary uploads. The file revision prevents a late restore
from replacing a newer local edit.
Migration 23 adds bounded multipart Files backup support: `tal_file_catalog_epoch` with
mutation triggers across all seven Files catalog tables for snapshot consistency,
`tal_file_export_sessions` for cursor-based UTF-8 byte-bounded part streaming, and
`tal_file_import_sessions` / `tal_file_import_parts` / `tal_file_import_{folders,files,versions,links,pending}`
for isolated, resumable, cross-part-validated staged imports.

## Files & Storage (R2, optional)

`apps/agent/src/files/` — see [files.md](files.md).

- **Storage adapter (`files/storage.ts`)**: narrow `FileStorage` interface backed by
  `R2FileStorage` (strictly scoped to `talorys/<installation_id>/`) when the optional `FILES`
  R2 binding is present. Without `FILES`, core Talorys runs normally on Workers Free, the Files
  nav link stays hidden, and file write routes return `503 FILES_NOT_CONFIGURED`.
- **Quota ledger (`files/quota.ts`)**: exact, idempotent accounting upholding
  `total_managed_bytes = committed_bytes + reserved_bytes + derivative_bytes + cleanup_bytes`
  plus atomic file/version count reservations, delta-based cleanup queueing, single-release
  cleanup completion, explicit derivative ownership, and deterministic consistency verification.
- **3-step uploads & durable restore (`files/uploads.ts`, `files/backup.ts`, `files/backup-multipart.ts`)**: idempotent
  capacity reservation, pre-claim stream validation, protected stream initialization with
  deterministic failure settlement (no stranded `receiving` attempts or premature cleanup),
  raw binary streaming with exact byte-length enforcement (0-byte files rejected), incremental
  SHA-256 hashing, magic-byte MIME sniffing, distinct attempt keys, claim generation fencing,
  bounded UTF-8 cursor-based v2 multipart manifest export/staged import (with legacy v1
  compatibility), durable `tal_file_restore_attempts` tracking with concurrency fencing and
  orphan cleanup, and zero SQLite transactions held across R2 I/O.
- **Document extraction, privacy, citations & budgeting (`files/processing.ts`, `files/retrieval.ts`,
  `agent/runner.ts`, `tools/registry.ts`)**: on-demand native UTF-8 or consented Workers AI
  `toMarkdown()` conversion (PDF/DOCX/XLSX/raster images), 512 KiB canonical Markdown
  derivative in R2, retryable `retry_scheduled` recovery preserving `pending_generation`,
  monotonic generation + attempt lease fencing across all async boundaries, durable
  conversation-level `doc_protected` state blocking outbound tools (`web_search`, `mcp_*`),
  memory writes (`remember`, `update_memory`), `autoMemory`, and pending external approvals at
  discovery and execution time, turn-scoped `TurnSourceRegistry` citations covering initial
  and mid-turn document tool excerpts, and provider-compatible token budgeting integrated with
  `context-budget.ts`.
- **Durable scheduling, bounded purge & cursor reconciliation (`files/jobs.ts`)**: coalesced
  Agents SDK scheduler (`runFileJobs`) computing the minimum across queued/retry jobs, future
  cleanup retries, running job leases, active upload/restore/pin expirations, and maintenance
  deadlines (with 60s storage outage backoff and restart repair); bounded incremental R2
  batch-delete purges; and two-directional persistent-cursor reconciliation (R2 prefix → SQLite
  and SQLite versions/derivatives → R2).

## Event Ingestion Pipeline

`apps/agent/src/events/` — see [event-ingestion.md](event-ingestion.md).

- **Ingestion (`POST /api/events/ingest/:sourceId`)**: isolated from owner session,
  CSRF, and personal access token middleware. Enforces streaming raw body size limits
  before parsing, authenticates via source-scoped Bearer HMAC (`tev_…`) or GitHub
  `X-Hub-Signature-256` HMAC-SHA256 with bounded auth-failure throttling, re-validates
  authoritative source enabled state and `credential_revision` inside the commit
  transaction, deduplicates atomically on `(source_id, external_id)` (plus bounded
  `tal_event_dedup` tombstones), persists to SQLite, arms one coalesced Agents SDK
  schedule (`runEventDispatcher`), and returns HTTP `202` (or retryable `503` if
  scheduling fails temporarily) without waiting for rules or AI.
- **Coalesced Dispatcher (`events/dispatcher.ts`)**: serializes scheduling with
  create-before-cancel semantics, stale-schedule guards, and actual-alarm
  reconciliation on duplicate deliveries (preserving retry backoff); claims events
  one at a time with unique lease tokens; isolates per-event exceptions; persists
  execution plans inside atomic claim-fenced SQLite transactions (recording
  `plan_warning` when the 15-action ceiling omits excess actions); recovers expired
  leases on `TalorysAgent.onStart` and during alarm ticks without interfering with
  `AutomationService` schedules; retries retryable errors with backoff (1 min, 5 min,
  fail/partially_failed); and runs opportunistic bounded UTF-8-byte retention cleanup.
- **Rules & Actions (`events/rules.ts`, `events/templates.ts`, `events/actions.ts`, `events/state.ts`)**:
  deterministic Trigger → Conditions → Actions engine with safe `{{path}}` template
  substitution (no eval, regex, or prototype traversal), persisted stable execution
  plans (`eventId:ruleId:actionId`) separated from authorization generations
  (`source_auth_revision` and `rule_version`), terminal `ignore_event` skipping,
  atomic SQLite transactions (including memory approvals), post-commit best-effort
  Web Push (external push may fail without durable retries while committed internal
  notifications remain durable and deduplicated), lazy + authoritative approval
  expiration, and immediate terminal revocation of unfinished, failed, and
  awaiting-approval runs when sources or rules are disabled, modified, or deleted.

## Free-tier choices

Core Talorys runs on the Cloudflare Workers Free plan: a single SQLite-backed Durable Object
holds all workspace data and metadata with no R2 bucket required. Optional Files storage uses
a separate R2 subscription with account-wide overage caveats only if explicitly opted in
(see [files.md](files.md)). Static
assets are served without invoking Functions (Pages routes only `/api/*` to the
function). Reminders and digests are deterministic. Chat context allocation
(`agent/context-budget.ts`) reserves mandatory system instructions and the full
latest owner message first, protects a bounded share of remaining budget for
recent conversation history so large MCP tool schemas cannot crowd it out,
selects tools deterministically within the remaining schema budget, and computes
historical overflow *after* tool schemas and tool-result headroom are accounted
for. Summarization runs at most once per turn within its own token and daily AI
request limits, reading bounded chronological batches (`limit = 64`) directly
from SQLite via `(created_at, rowid)` keyset pagination (`ConversationRepository.unsummarizedBacklog`)
independent of the 200-message recent context window (`recentContextMessages`).
Its resumable `(summary_upto, summary_upto_id, summary_upto_offset)` cursor
indexes exclusively into the immutable stored message body (`tal_messages.content`)
across Unicode-safe chunk boundaries — keeping partial offsets stable when
approval or task-plan statuses change between calls while attaching reconciled
outcome notes when each message completes — without skipping unprocessed content
or advancing on failed, empty, or cancelled runs. After summarization, the final
context is recalculated once (bounding summary growth if needed while keeping
safety rules and the latest owner message intact) and validated before dispatch. Later model steps drop
older exchanges or remove tool schemas to make room for a final answer while
preserving complete tool call/result pairs. The Workers AI binding refuses an
oversized estimated input before inference. Turn and tool logs record execution
status, duration and call counts without logging argument or result content.
