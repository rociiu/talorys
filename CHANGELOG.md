# Changelog

All notable changes to Talorys are listed here. Versions match the `create-talorys` package.

## Unreleased

### Added

- **Optional Talorys Files & Connected Workspace** — opt-in private personal file library backed by Cloudflare R2 Standard (`--files` / `--no-files` on install, explicit opt-in during `update`, or `enable files` later), with zero R2 requirement on default installations or default updates and graceful fallback if billing is declined or R2 access is unavailable during first-time setup. Upload once and link files across tasks, projects, notes (`talorys-file://`), chat, and interactive task plans without duplicating binaries
- **Exact Quota Accounting, Hardened Uploads & Durable Binary Restore** — idempotent 3-step streaming uploads and durable `tal_file_restore_attempts` backup binary restoration with pre-claim stream validation, deterministic settlement on stream initialization or R2 failures (zero stranded attempts or duplicate quota releases), exact byte-length verification, incremental SHA-256 hashing, magic-byte MIME sniffing, atomic byte/file/version-count reservations, delta-based idempotent cleanup, immutable versions with replace flow, virtual folders (up to depth 16), authenticated byte-range downloads (`206`/`416`) with sandbox CSP headers, Trash/Restore, bounded incremental permanent purge, and two-directional cursor-based reconciliation
- **Document Processing Retries, Durable Privacy & Turn-Scoped Citations** — native UTF-8 extraction for text/Markdown and consented Workers AI `toMarkdown()` conversion for PDF/DOCX/XLSX/raster images, retryable `retry_scheduled` recovery with monotonic generation + attempt lease fencing, coalesced Agents SDK future-deadline scheduling, durable conversation-level `doc_protected` privacy across follow-up turns/summaries/retries/restarts/trash/purge/restore (blocking `web_search`, `mcp_*`, `remember`, `update_memory`, and `autoMemory` at discovery and execution time), turn-scoped `TurnSourceRegistry` citations (`[S1]`) covering initial and mid-turn tool excerpts, and provider-compatible document context budgeting
- **Large-Library Multipart Files Backup, Explicit Completion Semantics & Five-Language Localization** — bounded UTF-8 byte-sized v2 multipart Files manifest export and resumable staged import (supporting up to 10,000 files, 20,000 versions, and >25 MiB multibyte metadata without buffering the full manifest in Worker memory, with catalog-epoch snapshot consistency, export pin renewal, per-part idempotent retries, cross-part relationship validation, and legacy v1 single-manifest compatibility); unified `complete` / `partial` / `failed` completion model across browser and CLI with documented exit codes (`0` complete, `1` failed, `2` partial, plus `--allow-partial`); consistent Files-disabled capability enforcement; Settings R2 activation guide, Today announcement, health checks, and reconciliation; and complete translations across English, Polish, Korean, Simplified Chinese, and Traditional Chinese

### Upgrading

- Run `npx create-talorys@latest update` as usual. Migrations 20–23 add the optional Files tables, durable restore tracking, attempt fencing, reconciliation cursors, conversation-level `doc_protected` privacy columns, restore target tracking, and multipart backup export/import staging tables with catalog-epoch invalidation triggers — without affecting existing data or requiring R2. Interactive upgrades default to **Update without Files** and remember declined choices; unattended `update --yes` upgrades cleanly without R2 and preserves any previously provisioned bucket (failing closed if a provisioned bucket is missing). Run `npx create-talorys@latest enable files` whenever you want to add optional R2 storage.

## 0.5.0 — 2026-12-18

### Added

- Open the **Command Palette** with Cmd/Ctrl+K to find projects, notes, and chats, jump to a page, or start an action (#142)
- Search across all pages of tasks, filter by project, and set a due date and priority when adding a task (#142)
- Undo task completion from Today or Tasks to restore the previous status. Undo leaves the task alone if you’ve completed it again since then (#142)
- Switch Notes to a wider layout on large screens. Talorys remembers your choice. Filter notes by project and create notes directly in the selected project (#141, #142)

### Changed

- Grouped sidebar links, added a five-tab mobile navigation bar, and moved notifications into a drawer (#142)
- In Chat, jump to the latest message or follow links from successful tool actions to the relevant pages (#142)
- Redesigned the website with light and dark themes, a workspace tour, and updated screenshots in the README (#142)
- Updated Vite from 8.3.4 to 8.4.4 (#140) and removed the older copy from the workspace lockfile

### Fixed

- Fixed highlighting and cursor movement for quoted tasks in Notes. Wide Markdown tables now scroll within the preview (#141)
- Fixed theme settings getting out of sync after rapid changes or a failed save (#142)
- Fixed duplicate items on Today and made dismissing a suggestion affect only that suggestion (#142)

### Upgrading

- Run `npx create-talorys@latest update` to update the Worker and frontend together. Migration 14 adds `completion_version` to `tal_tasks` and initializes it for existing tasks. Task statuses stay unchanged.

## 0.4.0 — 2026-12-16

### Added

- **Event Ingestion Pipeline** (#86, #126) — receive, validate, deduplicate, and process authenticated webhooks from GitHub (HMAC-SHA256), Home Assistant, iOS Shortcuts, and custom applications inside your own SQLite Durable Object, with zero paid Cloudflare services required
- **Event Sources, Deterministic Rules & Safe Templates** — manage sources with one-time 256-bit credentials, build Trigger → Conditions → Actions rules (`create_task`, `create_note`, `send_notification`, `propose_memory`, `record_activity`, `ignore_event`), preview rules with zero side effects, and use four built-in GitHub rule templates
- **Coalesced Durable Object Event Dispatcher** — persistent batch processing, lease-based restart recovery, exponential retry backoff, atomic idempotent actions, bounded retention cleanup, and optional off-by-default AI classification with independent daily budgets
- **Events UI & Today Integration** — Activity, Sources, and Rules views with event detail inspection, pending approval resolution, and a Today recent activity card
- **Backup & Installer Support for Events** — portable event metadata export/import without credentials (imported sources and rules arrive disabled; historical events are never replayed) and safe provisioning of `EVENT_CREDENTIAL_KEY` in `create-talorys`
- **Optional You.com web search provider** (#113, #133) — pick You.com in Settings → Integrations → Web search. Works without a key through You.com's free MCP server, or set `YDC_API_KEY` to use the search API with higher limits. Off by default, like the other providers.
- **Complete Web UI Localization & Polish Support** (#46, #138) — localized all remaining web UI screens (Chat, Notes, Markdown, Automations, Settings, Events, and all integration/security cards), added complete **Polish (`pl`)** localization alongside English, Korean, Simplified Chinese, and Traditional Chinese with full 1,193-key parity, locale-aware wall-clock schedule formatting, structured validation and password-policy error localization, and presentation-only default note titles

### Fixed

- Improved Markdown editor correctness and note saving reliability (#123)
- Used `redirect: "manual"` in web search fetches for Cloudflare Workers compatibility (#128)
- Avoided modulo bias in `create-talorys` installation ID generation (#129)
- Eliminated exponential regex backtracking in `WriterEditor` task parsing (#130)
- Used the last millisecond of the local day for Today quick-add tasks (#132)

### Changed

- Required Node.js 22.12+ to match Wrangler 4.171.0 (#125)
- Updated dependencies: `react-router` 8.5.1 (#124), `cross-spawn` 7.1.2, and `ws` 8.23.1 (#125)
- Hardened GitHub Actions workflows with explicit read-only contents permissions and SHA-pinned actions (#131, #136)
- Named `web_search` in tool-safety documentation (#137)

### Upgrading

- Requires Node.js 22.12 or newer.
- Migration 13 adds `tal_event_sources`, `tal_events`, `tal_event_rules`, `tal_event_action_runs`, `tal_event_dedup`, and `tal_event_daily_counts`. Existing data is untouched. Run `npx create-talorys@latest update` to update and provision `EVENT_CREDENTIAL_KEY` (required for GitHub webhook signing secrets; generic bearer-token sources continue working with `SESSION_SECRET`).

## 0.3.0 — 2026-11-23

### Added

- **Simplified and Traditional Chinese** interface localization (#121)

### Fixed

- Web Push registration is more reliable across worker activation, browser restarts and subscription rotation, with backend-confirmed device state, persistent feedback and manual retry (#117, #120)

### Changed

- Updated Hono to 4.13.16 (#116)

### Upgrading

- No database migration or backup-format change. Run `npx create-talorys@latest update` as usual.

## 0.2.0 — 2026-11-15

### Added

- **Today**: a personalized daily dashboard with exact task counts, a three-task focus, overdue and upcoming work, project activity, upcoming reminders and automations, and deterministic next-step suggestions. It uses existing structured data, makes no AI requests, and keeps working when AI is unavailable
- Lightweight project list and detail pages, with actionable task counts and contextual links between projects, tasks and chat planning
- A lightweight, skippable first-use guide with example actions and links to create a first task or reminder; dismissal is remembered in the current browser
- English and Korean localization for the Today dashboard, project pages and first-use guide
- **Chat alerts**: a system notification when a reply finishes or needs approval while the window is out of focus
- A notification when a scheduled automation fails, sent once until it succeeds again
- **Web search (optional)**: a built-in `web_search` tool in chat backed by Tavily or Exa, with your own key as a Worker secret (`TAVILY_API_KEY` or `EXA_API_KEY`). Off by default (Settings → Integrations). Each query asks for approval unless you choose otherwise, only the query is sent, it's never used by scheduled routines, and a backup import can't turn it on. See [docs/web-search.md](docs/web-search.md).

### Fixed

- An interrupted additive migration can now resume without recreating an existing column or losing its data; the remaining statements and schema-version update still run transactionally
- A chat message that never reached the server goes back to the composer instead of being lost, and Retry only appears when there's something to retry
- A reply generating in one conversation no longer replaces Send with Stop in the others, where Stop cancelled the wrong reply
- A failed page load or render shows a way to reload instead of a blank screen, and a tab left open across an update reloads itself
- Note autosave backs off when saves fail, with one "Couldn't save" status instead of a stream of errors
- The note's project picker no longer collapses to a blank box, and automation names are no longer cut to a few letters on phones
- Connection failures read "Can't reach Talorys" instead of "Failed to fetch"
- `create-talorys reset-password` now clears a login lockout, as the docs said it did, and `Retry-After` reflects the client's own failures

### Changed

- Today is the signed-in landing page and the first desktop and mobile navigation destination; Chat remains a first-class destination
- Task details use a shared editor, and Today can open or complete tasks, filter overdue work, start a project plan in Chat, or create a reminder without sending anything automatically
- Accessibility: higher contrast for secondary text, warning and success colors and off switches; finished replies are announced to screen readers; dialogs have names; the conversation menu closes on Escape or a press elsewhere; Copy stays visible when focused; browser tabs are titled after what's open
- `GET /api/health` shows the exact version and schema only to a signed-in session or access token
- Importing a backup no longer changes the agent name, which goes into the system prompt

### Upgrading

- Today adds `GET /api/today` but no database migration or backup-format change. Existing installations keep their Durable Object namespace, data, settings and backup compatibility; run `npx create-talorys@latest update` as usual.

## 0.1.8 — 2026-11-03

### Added

- **Korean** as the second interface language, with the web UI translated (#64, #76, #77, #79, #83, #93)

- **AI task planning.** Ask Talorys to plan a goal ("Help me prepare for my trip to Japan") and it proposes a structured plan as a card in chat: tasks with priorities, optional due dates (suggested dates are marked as suggestions) and an optional existing or new project. You can edit titles, descriptions, priorities and dates, remove tasks or change the project, then confirm or cancel. Nothing is created until you confirm; confirming creates every task (and the new project) in one transaction, at most once, even if the button is pressed twice or in two tabs. Plans expire after 24 hours, survive reloads, and use no extra AI requests for editing or confirming.

- **Remote MCP servers.** Connect remote MCP servers (Streamable HTTP, with no authentication, a bearer token, or OAuth sign-in with PKCE and dynamic client registration) in Settings → Integrations and choose which of their tools Talorys may use in chat. Tools start off; each enabled tool either asks for your approval on every call (the default) or runs without asking. Calls share the chat's tool limits, are never made by scheduled routines, and send only the call's arguments to the server. Tokens are stored encrypted. See [docs/mcp.md](docs/mcp.md).

### Changed

- A new one-off reminder defaults to 9:00 tomorrow, and the empty chat greets you for the hour, both in your timezone (#100, #101)
- Code blocks show the full language name (#97)
- Dependency updates (#74, #75, #105, #106)

### Fixed

- Importing a backup keeps newer local edits to tasks, notes and projects, and a conversation renamed after the backup was made (#96, #104)
- A checkbox inside a code sample or fenced block no longer becomes a task (#69, #90)
- Only the clicked nested task is toggled (#95)
- An in-progress task is not listed under both today and upcoming (#99)
- A past time is rounded the same way as the same time ahead (#98)
- A monthly schedule says when it falls back to the last day of shorter months (#71)
- A one-off automation whose time passes after a timezone change is paused (#87)
- Approval cards stay accurate after pending actions are pruned (#81)
- Editing a memory deletes its old activity line (#88)
- Each IPv4-mapped client keeps its own login limit (#89)
- A family emoji is not split when a conversation title is cut (#91)
- An unlabeled provider key is redacted in installer output (#92)

### Upgrading

- Migration 12 adds the `tal_mcp_servers` and `tal_mcp_tools` tables and a `result` column on pending actions. `npx create-talorys@latest update` adds the new `MCP_CREDENTIAL_KEY` secret; without it, only MCP servers without authentication can be added. Backups include MCP server names and URLs (never tokens); imported servers arrive turned off.
- Migration 11 adds the `tal_task_plan_drafts` table. Existing data is untouched. Plan drafts are not included in backups, and plan cards in imported conversations are dropped, like approval cards.

## 0.1.7 — 2026-10-19

### Added

- Personal access tokens, so external tools and other AI assistants can use your Talorys (#60)
- Notifications are delivered as Web Push (#28)
- Chat finds tasks, notes and automations by meaning, not only by exact words (#50, #53)
- Automations can be edited after they are created (#52)
- Better automation scheduling and a run history (#63)
- Memory conflicts can be decided with Clef; without Clef they go to review (#22, #41)
- Token provenance tracking and model-specific estimates of AI consumption (#30)
- A project website on GitHub Pages, linked from the README, and an Install with Appflare button (#23, #47, #48)

### Fixed

- Automation runs no longer overlap or get stuck (#65)
- Rescheduling an automation to a time that has passed is rejected (#56)
- Reminder and AI automation messages stay required when editing (#55)
- Weekly schedules are described without repeated weekdays (#54)
- Impossible dates in offset timestamps are rejected (#66)
- A task is resolved by its exact title before partial matches (#59)
- Notes searches keep the project filter (#67)
- Truncated conversation titles and reminder names no longer split an emoji (#68)
- Project names stay visible in the Projects dialog (#49)
- The layout stays steady when a text field takes focus on a phone (#38)
- Follow-ups from the release audit for push and automations (#72)

### Security

- Installer error details redact bearer tokens and quoted values (#57)
- A malformed session cookie is treated as signed out (#58)
- Request bodies stop being read as soon as they pass the size limit (#40)
- The owner can still sign in during a distributed attack; IPv6 addresses are grouped by /64 (#39)
- Notification clicks stay on the app's own origin (#36)

### Upgrading

- A `.dev.vars` created before push existed gets Web Push keys added automatically (#37)
