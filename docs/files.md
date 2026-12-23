# Talorys Files & Connected Workspace (Optional)

Talorys Files adds an optional, private personal file library backed by **Cloudflare R2 Standard** storage inside your own Cloudflare account.

Files are **independent workspace entities** — upload once and link across tasks, projects, notes, chat conversations, and AI task plans without duplicating binaries. Renaming or moving a file updates metadata only and never rewrites R2 objects. Deleting a task, note, project, or conversation removes only its link; the file stays safely in your library until you explicitly trash and permanently purge it.

---

## Optional by Design & Cloudflare R2 Billing Disclosure

Default Talorys installations remain unchanged: **no R2 bucket is created and no R2 subscription is required** unless you explicitly opt in. Without a `FILES` R2 binding, all other Talorys features work identically, Files stays out of primary navigation, and Settings → Integrations explains how to opt in.

> **Important Cloudflare R2 disclosure:**
> - **Workers Free plan vs. R2 subscription**: Talorys runs on the Cloudflare Workers Free plan, but Cloudflare R2 requires an **active R2 subscription** on your Cloudflare account, even when your usage stays within Cloudflare's included monthly allowances (10 GB-month storage, 1 million Class A operations, 10 million Class B operations for R2 Standard).
> - **Account-wide allowances & overages**: Included allowances are **account-wide**, not per bucket or per Talorys installation. Usage exceeding Cloudflare's included allowances may incur Cloudflare charges. **Talorys' local storage cap does not guarantee a zero Cloudflare bill.**
> - **Local estimates**: Storage and operation meters shown in Talorys are conservative local estimates — always check the Cloudflare R2 dashboard for authoritative account-level billing and quota usage.

---

## Enabling Files & Upgrade Consent

### Fresh installation

Fresh installations do **not** create an R2 bucket by default. Pass `--files` explicitly (and `--accept-r2-billing` when running non-interactively with `--yes`):

```bash
npx create-talorys@latest --files
# Non-interactive:
TALORYS_OWNER_PASSWORD=... npx create-talorys@latest --yes --files --accept-r2-billing --account-id <id>
```

### Existing installation upgrade

Run the normal update from the directory containing `talorys.json`:

```bash
cd talorys
npx create-talorys@latest update
```

- The default interactive upgrade selection is **Update without Files** so ordinary upgrades never provision R2 unintentionally.
- Selecting **Update with Files** displays the Cloudflare R2 subscription and overage disclosure and requires an **explicit affirmative billing confirmation** (defaulting to **No**) before provisioning a bucket.
- Previously provisioned R2 buckets, installation IDs, and object prefixes are preserved across updates. If a previously recorded bucket is missing, updates **fail closed** rather than silently creating an empty replacement or dropping a working `FILES` binding.
- You can opt in later at any time with `npx create-talorys@latest enable files`.
- If initial optional R2 provisioning is unavailable (for example, missing R2 subscription or permissions), interactive upgrades continue updating the application without Files and warn you so you can retry later.
- For unattended upgrades, `update --yes` preserves the current storage configuration; pass `--accept-r2-billing` explicitly (`npx create-talorys@latest update --yes --accept-r2-billing`) to opt into Files.

What the installer guarantees:
1. Never runs delete commands against your R2 bucket or files (disabling Files in Settings never deletes your bucket).
2. Refuses to silently adopt an unrelated pre-existing bucket name.
3. Persists the intended bucket name (`talorys-<installation-id>-files`) in `talorys.json` before requesting creation so interrupted provisioning can resume safely.
4. Binds the single private R2 Standard bucket (`FILES`) **only** to the private agent Worker — never to Cloudflare Pages.
5. Validates and preserves compatibility with older `talorys.json` manifests.

### API token permissions (if not using browser OAuth)

When using `CLOUDFLARE_API_TOKEN` to provision or update Files, add:
- `Account › Workers R2 Storage › Edit`

### One-Worker standalone deployment (`wrangler.standalone.jsonc`)

1. Create a private R2 bucket in your Cloudflare account:
   ```bash
   npx wrangler r2 bucket create talorys-files
   ```
2. Uncomment the `r2_buckets` block in `apps/agent/wrangler.standalone.jsonc` with `binding: "FILES"` and your bucket name, then redeploy the Worker.

---

## Storage Architecture, Quota Ledger & Recovery

- **Binaries** live in your private R2 Standard bucket strictly under the installation-scoped prefix:
  - Originals: `talorys/<installation_id>/originals/<file_id>/<version_id>/<attempt_id>`
  - Derived extracted Markdown: `talorys/<installation_id>/derived/<version_id>/<generation>/<artifact_id>`
- Object keys are server-generated UUID paths — never derived from user filenames or folders.
- **Authoritative metadata** lives in your Durable Object SQLite database (Migrations 20–22): virtual folders, immutable versions, upload sessions/attempts, durable restore attempts (`tal_file_restore_attempts`), background jobs, cleanup queue, extracted FTS5 chunks, usage/ops ledgers, export pins, conversation document privacy flags, and typed entity links.

### Exact, idempotent storage accounting

Talorys maintains a single accounting invariant across all settled and in-flight operations:

```text
total_managed_bytes =
    committed_original_bytes
  + active_reserved_bytes
  + active_derivative_bytes
  + pending_cleanup_bytes
```

- **Atomic reservations**: Both byte capacity and file/version count capacity (`reserved_files`, `reserved_versions`) are reserved atomically before R2 I/O begins. Replacement uploads reserve a version slot without consuming an extra file slot.
- **Idempotent transitions**: Upload cancellation, expiration, commit, restore settlement, derivative staging, and physical cleanup completion use conditional SQLite state guards so duplicate callbacks or late async settlements cannot double-release or underflow accounting.
- **Delta-based cleanup queue**: Duplicate cleanup requests for the same R2 object key coalesce on key and adjust `cleanup_bytes` only by any positive byte-size delta. Completing a cleanup entry releases its accounting exactly once.
- **Explicit derivative ownership**: Derivative capacity is reserved transactionally before writing to R2; failed reservations never subtract unrelated files' derivative bytes.
- **Deterministic verification**: `checkLedgerConsistency()` / `recomputeLedger()` recompute exact expected totals from underlying SQLite tables and verify incremental accounting agreement.

### Durable upload & restore lifecycles

- **Uploads**: `POST /api/files/uploads` (idempotent capacity reservation) → `PUT /api/files/uploads/:id/content` (raw binary streaming with exact byte-length enforcement, incremental SHA-256 hashing, and magic-byte sniffing) → `POST /api/files/uploads/:id/complete` (atomic commit). SQLite transactions never remain open across R2 network I/O.
- **Backup binary restores**: Follow the same durable lifecycle via `tal_file_restore_attempts` — validating the manifest, reserving storage/transfer/daily-op capacity, claiming a fenced restore attempt before R2 I/O, streaming verified bytes to a unique installation-scoped key, verifying SHA-256 and exact length, committing the immutable version atomically, and durably scheduling cleanup for any failed or expired attempt.

### Durable background scheduling & reconciliation

- **Coalesced Agents SDK scheduler (`runFileJobs`)**: Calculates the next wake-up deadline as the minimum across earliest queued job, earliest scheduled job retry, earliest cleanup retry (including future backoff entries), earliest running job lease expiration, earliest active upload reservation expiration, earliest restore attempt expiration, earliest export pin expiration, and the next periodic maintenance window.
- Never invokes Durable Object `setAlarm()` directly; does not interfere with existing automations or event schedules; coalesces safely without allowing later deadlines to replace earlier necessary wake-ups; backs off for 60 seconds during storage outages to avoid busy loops; repairs missing or interrupted schedules on Durable Object restart without waiting for a user to open the app.
- **Two-directional cursor-based reconciliation**: Runs in bounded per-tick pages using persistent cursors (`reconcile_cursor`, `reconcile_version_cursor`, `reconcile_derivative_cursor`) so sweeps eventually cover the entire managed library:
  1. **R2 → SQLite**: Scans only `talorys/<installation_id>/`, revalidates ownership transactionally (protecting active uploads, restore attempts, and extraction staging), never blindly adopts unknown objects, and flags or reports orphans cleanly.
  2. **SQLite → R2**: Checks ready versions and active derivatives in cursor order, marking missing objects accurately and updating accounting.

---

## Built-In Guardrails & Limits

| Limit | Default | Notes |
| --- | --- | --- |
| Managed storage cap | 8 GB | Configurable in Settings (10 MiB minimum, up to 100 GB ceiling) |
| Single file upload size | 50 MiB | Enforced via actual streamed byte count; 0-byte files are unsupported |
| Document extraction input | 10 MiB | Larger files still upload and download safely |
| Canonical extracted UTF-8 Markdown | 512 KiB / version | Clean UTF-8 truncation marks `ready_partial` |
| Indexed chunks per version | 128 chunks | ~1,600 chars/chunk with 160-char overlap |
| Aggregate SQLite FTS5 index cap | 64 MiB | Separate from R2 quota; originals remain downloadable if full |
| Total files / retained versions | 10,000 / 20,000 | Enforced atomically including in-flight reservations and Trash |
| Concurrent active transfers | 3 | Shared across active uploads and backup binary restores |
| Daily upload transfer cap | 500 MiB / UTC day | Attempted/reserved upload and restore bytes |
| Daily extraction jobs | 10 / UTC day | Configurable up to 100; charged on actual processing attempts |
| Daily R2 op local estimates | 10K Class A / 50K Class B | Keeps 250-op reserve so cleanup never stalls |
| Trash retention | 30 days | Auto-purged by scheduled maintenance unless export-pinned |
| Max folder depth | 16 levels | Empty-only folder deletion; cycle-checked |
| Chat attachments / project scope | 5 attachments / 10 project files | Pinned to immutable `version_id` |
| Browser fallback backup export | 256 MiB / 50 files | Used when File System Access API is unavailable; CLI handles larger libraries |

---

## Format Policy Matrix & Safe Previews

MIME types are sniffed from magic bytes on the first 4 KiB during upload rather than trusting browser-supplied headers or filename extensions. **Talorys does not perform malware scanning.**

| Category | Formats | Storage & Download | Safe In-App Preview | Document Extraction |
| --- | --- | --- | --- | --- |
| Plain text & structured text | `.txt`, `.csv`, `.json` (and `.tsv`, `.log`) | Yes | Plain text (up to 512 KiB) | Native UTF-8 (no AI call) |
| Markdown | `.md`, `.markdown` | Yes | Sanitized Markdown (no raw HTML) | Native UTF-8 (no AI call) |
| Safe raster images | `.png`, `.jpg`/`.jpeg`, `.webp` | Yes | Authenticated `blob:` image | Optional Workers AI (`toMarkdown()`) with consent |
| Supported Office & PDF documents | `.pdf`, `.docx`, `.xlsx` | Yes | Download / extracted text view | On-demand Workers AI (`toMarkdown()`) with consent |
| Other Office / macro / active / archives | `.docm`, `.xlsm`, `.pptx`, `.odt`, `.ods`, `.html`, `.svg`, `.js`, `.exe`, `.zip`, etc. | Yes (attachment only) | **Never rendered inline** | Disabled (`415 Unsupported Media Type`) |
| Zero-byte files (`0 B`) | Any | **Not supported** (`FILES_EMPTY_NOT_SUPPORTED`) | — | — |

- Spoofed HTML or SVG uploaded with a `.txt` or `.png` extension is detected during magic-byte inspection, forced to `preview_kind: "none"`, and served strictly as `application/octet-stream` with `Content-Disposition: attachment` and `Content-Security-Policy: default-src 'none'; sandbox`.
- Unavailable previews display explicit reasons (e.g., unsupported format, file too large for inline preview, content missing, or storage temporarily unavailable) while preserving download access whenever content is present.

---

## Document Processing, Retries & Generation Fencing

- **On-demand consent**: Native UTF-8 text/Markdown extraction runs locally without AI. Converting PDF, DOCX, XLSX, or raster images uses Cloudflare Workers AI `toMarkdown()` only after explicit owner consent (`acknowledged_ai_processing: true` or turning on **Automatically extract text from new uploads** in Settings → Integrations). Non-AI file operations continue working normally when Workers AI is unavailable.
- **Explicit state machine**: `not_processed → queued → processing → ready | ready_partial`, with transient failures transitioning `processing → retry_scheduled → processing` (bounded retries with exponential backoff) and terminal failures transitioning to `failed`, `unsupported`, `cancelled`, or `unavailable`.
- **Preserved generation & dual fencing**: Transient provider or storage failures preserve `pending_generation` (never cancelling the scheduled retry). Each extraction allocates a monotonically increasing `last_generation`, and every asynchronous I/O boundary (R2 read, Workers AI conversion, derivative write, chunk staging, final publication) revalidates **both** `pending_generation` and the active job's `attempt_token` (`lease_owner`). Expired or superseded workers cannot publish chunks or delete another attempt's staging artifacts.
- **Continuity during reprocessing**: While a new generation is being processed, the previously published `active_generation` stays searchable until the new generation atomically commits. Original file availability is never affected if extraction fails.
- **Usage charging**: Actual processing attempts charge the daily processing job budget, and cloud `toMarkdown()` conversions charge Workers AI usage tracking.

---

## Connected Workspace, Document Privacy & Citations

### Workspace links
- **Tasks**: Attach existing files or upload directly in the shared file picker; `POST /api/tasks` supports atomic `file_ids` (owner session only).
- **Projects**: Attach reference files directly to a project; project-scoped chat clearly communicates the bounded active scope (up to 10 active files) and displays when additional project files exist outside the subset.
- **Notes**: Attach files and insert stable internal Markdown links (`talorys-file://<file-uuid>`), which navigate inside Talorys without exposing external URLs.
- **Interactive Task Plans**: `propose_task_plan` supports optional `source_files`. Confirming a plan validates all source files transactionally inside SQLite (blocking confirmation if any source was trashed or purged) and atomically links created tasks and any created project.

### Durable conversation-level document privacy (`doc_protected`)
Once a conversation consumes private document context or accesses file metadata through file tools, Talorys persists `doc_protected = 1` transactionally on `tal_conversations`:
- **Persists across everything**: Survives follow-up turns without attachments, conversation summaries and history compaction, interrupted turns and retries, Durable Object restarts, trashing or purging the original document, and workspace backup/restore (monotonically preserved on import).
- **Discovery + execution enforcement**: Outbound tools (`web_search`, `mcp_*`), memory-write tools (`remember`, `update_memory`), and automatic memory extraction (`autoMemory`) are stripped **before** building the provider tool list and additionally blocked at execution time (including mid-turn escalation the moment `search_files` or `get_file_info` runs, and blocking execution of previously pending external tool approvals).
- **Scheduled isolation**: Scheduled AI routines never discover or execute file tools and cannot implicitly read private document content.
- **Retry scope locking**: Retrying a turn cannot expand previously authorized document scope (`attachments` / `project_id` overrides on retry are rejected).
- **No silent downgrade**: There is no toggle to strip `doc_protected` from an existing conversation, and explicit external disclosure from protected conversations is intentionally unsupported in this release. Normal conversations that never touch protected documents retain full existing functionality.

### Turn-scoped citations & context budgeting
- **TurnSourceRegistry**: Every document excerpt actually delivered to the model — whether pre-fetched into initial prompt context or returned mid-turn by `search_document_content` / `read_document_excerpt` — is registered in a turn-scoped source registry with stable sequential citation keys (`[S1]`, `[S2]`, …) and deduplication.
- **Strict validation**: Final assistant citations are validated against the turn registry; fabricated, unauthorized, or budget-excluded citation IDs are dropped before persistence. Citations preserve immutable `(file_id, version_id)` identity and distinguish chunk/section locators (`chunk_locator`) from verified page numbers (`page_locator`). Citing a valid source ID confirms the excerpt was delivered to the model, not that every claim in the surrounding sentence is verified by it.
- **Provider-compatible context budgeting**: All document payload elements (instruction framing, filenames, IDs, status notes, headings, locators, citation keys, excerpts, and tool results) are budgeted with Talorys' provider-compatible token estimator rather than assuming a fixed 4:1 character-to-token ratio. Mandatory system instructions, retry receipts, the latest owner message, and protected conversation history take priority; when headroom is tight, excerpts and metadata degrade gracefully and surface an incomplete-retrieval notice to the user.

---

## Files-Disabled Behavior Matrix

When an R2 bucket is configured (`FILES` binding present), the owner can toggle **Enable Files** off in **Settings → Integrations → Files & Storage**. Restrictions are enforced at the API, service, and AI tool execution levels (not just by hiding UI controls) so disabling Files never strands existing data or halts safety cleanup:

| Operation | Files enabled | Files disabled |
| --- | --- | --- |
| Browse existing metadata & folders | Allowed | Allowed |
| Download existing files | Allowed | Allowed |
| Export existing files (complete backup) | Allowed | Allowed |
| Upload new files | Allowed | Denied (`403 FILES_DISABLED`) |
| Restore new binary content | Allowed | Denied (`403 FILES_DISABLED`) |
| Replace existing file content | Allowed | Denied (`403 FILES_DISABLED`) |
| Start document extraction | Allowed | Denied (`403 FILES_DISABLED`) |
| New AI file-content / metadata retrieval | Allowed with scope | Denied |
| Trash, restore from Trash, or permanently purge | Allowed | Allowed |
| Background safety cleanup & reconciliation | Allowed | Allowed |

Historical chat attachments, citations, and `doc_protected` privacy restrictions remain preserved while Files is disabled.

---

## Versioning, Trash & Bounded Permanent Purge

- **Replace file** creates a new immutable version (`version_number + 1`) gated by optimistic concurrency (`expected_file_revision`). Prior versions remain accessible and historical chat evidence remains pinned to the exact immutable `version_id` originally referenced.
- **Move to Trash** hides a file from active views, unpublishes its search chunks, cancels pending extraction jobs, and blocks downloads and new links. **Restore** validates folder availability (falling back safely to root if the former folder was deleted) and reinstates the file cleanly.
- **Permanent Purge** requires explicit confirmation (`"PURGE"`), the current revision, and live link count verification (`expected_link_count`) so concurrent attachment changes are surfaced before deletion. Purge executes in bounded R2 batch-deletion slices (resumable across worker restarts for files with many retained versions), deletes all managed originals and derivatives for that file without touching unrelated live objects, releases storage quota, and anonymizes historical chat references. Active export pins block purge until the export finishes, is cancelled, or expires.

---

## Security & Browser Privacy

- **Owner cookie session only**: All `/api/files/*`, `/api/folders/*`, and `/api/{tasks,projects,notes}/:id/files*` routes require an authenticated owner cookie session plus CSRF (`x-talorys-request: 1`) and `Origin` checks. Personal access tokens (`tal_…`) and webhook sources are explicitly denied (`403`), including `POST /api/tasks` with `file_ids` and `POST /api/chat` with `attachments`.
- **Safe read vs. write routes**: `GET /api/files/backup/manifest` is strictly read-only; creating an export pin requires CSRF-protected `POST /api/files/backup/export`.
- **Private delivery**: No public R2 bucket access, no `r2.dev` URLs, and no presigned URLs. Downloads stream through authenticated Worker routes supporting `GET`, `HEAD`, and single byte ranges (`206` / `416`), with `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and RFC 5987 sanitized `Content-Disposition: attachment`.
- **Zero persistent browser binary storage**: File binaries are never stored in `localStorage`, `IndexedDB`, or `/sw.js`. Temporary `blob:` URLs for downloads or image previews are revoked on dialog close, unmount, and sign-out, and the in-memory upload queue is cleared on sign-out.

---

## Complete Backup & Restore

Talorys clearly separates two backup types:

1. **Workspace metadata backup** (`Settings → Privacy → Download backup`): Portable JSON archive of tasks, notes, projects, memories, conversations (including `doc_protected`), and metadata. Never contains binary file bytes, raw R2 keys, or credentials. Untrusted workspace backup imports ignore `settings.files` overrides.
2. **Complete Files & binary backup** (`Settings → Integrations → Files & Storage` or streaming CLI): Portable `manifest.json` with SHA-256 checksums plus immutable version binaries.

### Bounded-memory export options

- **Streaming directory export (modern desktop browsers)**: Uses the progressive File System Access API (`showDirectoryPicker`) to stream **one file at a time** directly to disk with incremental SHA-256 verification and `O(1)` browser memory, supporting cancellation and partial retries.
- **Conservative browser fallback**: In browsers without File System Access API support, sequential individual downloads are capped at **256 MiB total / 50 files** (releasing each temporary Blob before fetching the next). Libraries exceeding that cap are guided to the streaming CLI below.
- **Streaming CLI (recommended for large libraries up to 8 GB+)**:
  ```bash
  npx create-talorys@latest backup-files --url https://<your-site>.pages.dev --out ./talorys-files-backup
  npx create-talorys@latest restore-files --url https://<your-site>.pages.dev --from ./talorys-files-backup
  ```
  Streams one file at a time directly to/from disk with SHA-256 verification, resumes cleanly by skipping already-verified local files, and always releases export pins on completion, cancellation, or error.

### Backup lifecycle & integrity guarantees

1. **Export pinning**: `POST /api/files/backup/export` creates a temporary 2-hour export pin preventing concurrent purges from deleting exported versions mid-transfer. Pins are explicitly released via `DELETE /api/files/backup/pins/:id` in `finally` blocks and automatically expire via the background scheduler.
2. **Staged restore (`POST /api/files/backup/import/manifest` → `PUT /api/files/backup/import/objects/:versionId`)**:
   - Validates manifest structure as untrusted input: rejects duplicate IDs, cross-file version pointers, folder cycles/excessive depth, and limit violations; reports immutable version collisions and unavailable link targets explicitly (`conflicts`, `skipped_links`) without silently linking unrelated objects.
   - Generates fresh installation-scoped R2 keys (never accepting foreign keys or credentials from backups) and preserves `doc_protected = 1` on restored file-linked conversations.
   - Verifies exact byte length and SHA-256 checksum on every restored binary. Newly generated complete backups always include SHA-256 checksums; legacy manifests without checksums are handled conservatively (`verified: false`, reported in `unverified_version_ids`) and are never described as cryptographically verified.
   - For a multipart workspace backup, import each part in order. Files can appear as missing until the part with their version metadata arrives. Restore the binaries separately.
   - When a newer backup replaces an active file, the original stays available until the replacement passes verification. Editing the file locally before verification cancels the switch. The restored version remains in version history.

---

## Known Limitations

- **Zero-byte files** are rejected (`FILES_EMPTY_NOT_SUPPORTED`) for upload and restore.
- **No built-in malware scanner**: Uploaded files are never executed or rendered as active content, and magic bytes are verified, but binaries are not antivirus-scanned.
- **No embedded PDF renderer**: PDFs download safely and support consented Workers AI text extraction, without bundling a large client-side PDF rendering engine.
- **Browser fallback export cap**: Browsers without File System Access API are capped at 256 MiB / 50 files; larger libraries require either a File System Access API browser or `npx create-talorys@latest backup-files`.
- **No external disclosure from protected conversations**: Conversations marked `doc_protected` cannot invoke `web_search` or MCP tools in this release.
- **Local R2 meters**: Storage and Class A/B counters are local estimates, not authoritative Cloudflare account billing meters.

---

## Operations, Diagnostics & Real-Account Testing

In **Settings → Integrations → Files & Storage**:
- **Check storage** runs an owner-only bounded `list({ limit: 1 })` check against your R2 bucket (no AI inference) and reports reachability and latency.
- **Reconcile** advances bounded two-directional reconciliation cursors across your installation prefix (`talorys/<installation_id>/`) and SQLite version/derivative records.
- **Failed background jobs** can be inspected and manually retried.

### Real-account Cloudflare smoke test

Real-account Cloudflare tests require explicit credentials and authorization (they never run silently in CI or unit tests). To run the end-to-end live Files smoke suite (covering fresh install without Files, optional R2 provisioning, upgrade preserving bucket, upload, byte-for-byte & byte-range download, replace, task/project links, native extraction, optional Workers AI conversion, scoped chat, trash/restore, purge, accounting, and backup/restore):

```bash
CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_ACCOUNT_ID=... \
TALORYS_SMOKE_FILES=1 \
TALORYS_SMOKE_CLEANUP=1 \
npm run test:smoke
```

Add `TALORYS_SMOKE_AI=1` to also exercise live Workers AI document conversion (`toMarkdown()`) and a streamed chat turn. Disposable uniquely named resources are cleaned up when `TALORYS_SMOKE_CLEANUP=1` is set (and the smoke script prints exact resource names and cleanup commands if left intact for inspection).
