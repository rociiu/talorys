# Talorys Files & Connected Workspace

Talorys Files is an **optional** private personal file library backed by **Cloudflare R2 Standard** storage inside your own Cloudflare account. Core Talorys runs on the Cloudflare Workers Free plan with no R2 bucket or R2 subscription required.

Files are **independent workspace entities** — upload once and link across tasks, projects, notes, chat conversations, and AI task plans without duplicating binaries. Renaming or moving a file updates metadata only and never rewrites R2 objects. Deleting a task, note, project, or conversation removes only its link; the file stays safely in your library until you explicitly trash and permanently purge it.

---

## Optional R2 Provisioning & Billing Disclosure

Files is **opt-in**. Default installations (`npx create-talorys@latest`) and default unattended upgrades (`npx create-talorys@latest update --yes`) never create an R2 bucket or require an R2 billing acknowledgment.

> **Important Cloudflare R2 disclosure:**
> - **Workers Free plan vs. R2 subscription**: Core Talorys runs on the Cloudflare Workers Free plan without R2. Enabling optional Files storage requires an **active R2 subscription** on your Cloudflare account, even when your usage stays within [Cloudflare’s included monthly allowances for R2 Standard](https://developers.cloudflare.com/r2/pricing/).
> - **Account-wide allowances & overages**: Included allowances are **account-wide**, not per bucket or per Talorys installation. Usage exceeding Cloudflare's included allowances may incur Cloudflare charges. **Talorys' local storage cap does not guarantee a zero Cloudflare bill.**
> - **Local estimates**: Storage and operation meters shown in Talorys are conservative local estimates — always check the Cloudflare R2 dashboard for authoritative account-level billing and quota usage.

### Provisioning & Upgrade Matrix

| Scenario | Behavior |
| --- | --- |
| Fresh install without Files (`npx create-talorys@latest` or `--no-files`) | Succeeds on Workers Free with no R2 bucket or billing prompt (`--no-files` records `files_declined: true`) |
| Fresh install with Files (`--files`) | Displays R2 billing disclosure and requires explicit consent (interactive confirmation or `--accept-r2-billing`) |
| User declines billing acknowledgment on install or update | Warns, remembers `files_declined: true`, and continues deployment without Files |
| R2 permission denied during first-time setup | Cleans up uncommitted state and lets you continue installation/update without Files |
| Existing install without Files (`update`) | Interactive defaults to **Update without Files** and remembers declined choices; `update --yes` upgrades without R2 |
| Existing install with Files (`update` or `update --no-files`) | Always preserves the existing bucket and data; never deletes or detaches R2 |
| Enable Files in Settings | Releases with a [shared client](files-cloudflare-oauth.md) support Cloudflare consent without entering a client ID. Private client setup remains available. |
| Enable Files later (`npx create-talorys@latest enable files`) | Opts an existing installation into R2 (works even if previously declined); requires billing confirmation or `--accept-r2-billing` |
| Previously provisioned bucket missing remotely | **Fails closed** — never silently creates a blank replacement bucket |

What the installer guarantees:
1. Never runs delete commands against your R2 bucket or files.
2. Refuses to silently adopt an unrelated pre-existing bucket name.
3. Persists the intended bucket name (`talorys-<installation-id>-files`) in `talorys.json` before requesting creation so interrupted provisioning can resume safely.
4. Binds the single private R2 Standard bucket (`FILES`) **only** to the private agent Worker — never to Cloudflare Pages.
5. Validates and preserves compatibility with older `talorys.json` manifests without blocking upgrades for installations that do not use R2.

### Connect storage from Settings

If Files is not yet enabled, select **Enable Files** on Today or open **Settings → Integrations → Files & Storage**.

1. Open the [Cloudflare R2 dashboard](https://dash.cloudflare.com/?to=/:account/r2/overview) for the account hosting Talorys. Under **Storage & databases → R2 → Overview**, complete checkout if prompted.
2. Follow the connection option shown in Settings.
   - **Installer command** — Open a terminal in the folder containing `talorys.json`, run `npx create-talorys@latest enable files` and confirm the billing prompt. No OAuth client registration is needed.
   - **Authorize with Cloudflare** — Review the bucket, permissions and R2 charges. Select the button. Check your exact Talorys address if prompted, then approve the hosting account in Cloudflare. Stay in the same tab.
3. Talorys creates the private bucket, connects it to the agent Worker and checks storage. Choose **Open Files** once the check passes, then upload your first file. If deployment takes longer, select **Check storage** before retrying.

The [shared authorization page](files-cloudflare-oauth.md) receives your installation origin only when you start this flow. The one-time code passes through the browser. Token exchange happens in your own installation. You can avoid the shared page by opening **Other setup options**.

#### Manual authorization

To connect without the installer or shared authorization, expand **Other setup options** in Settings.

1. On an HTTPS installation managed by create-talorys, open **Cloudflare OAuth clients** from Settings. In the hosting account, choose **Manage Account → OAuth clients → Create client**. Register a [private client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) for this site once, or reuse one with the same settings.
   - Name it **Talorys Files**. Choose **Code**, **Authorization Code** and token endpoint authentication **None** (PKCE).
   - Copy the exact redirect URL from Talorys. It ends in `/settings/cloudflare`.
   - Require only Workers Scripts Write (`workers-scripts.write`) and Workers R2 Storage Write (`workers-r2.write`). These permissions allow changes across the account. Only authorize a deployment you trust.
2. Paste the **client ID** into Settings. Older installations may also ask for the hosting account ID. Never enter a client secret or API token. Review the Worker and bucket names, acknowledge R2 billing, then choose **Authorize with Cloudflare**. Approve access for the hosting account.
3. Cloudflare returns you to Talorys. It creates a private bucket, adds the `FILES` binding to the agent Worker and checks storage. Select **Open Files** once the check passes. If deployment takes longer, select **Check storage** in Settings before retrying.

The request expires after ten minutes and must finish in the same signed-in session. Talorys uses [PKCE](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/), requests no offline access, keeps the access token in memory and attempts to revoke it after setup. Files uses the Worker binding afterward. You may remove the dedicated client after setup.

If authorization fails, check the account, permissions and redirect URL before starting again. If binding fails after creation, retry with the same account. Talorys checks the bucket creation timestamp and refuses to adopt an unrelated bucket. Do not delete a conflicting bucket to retry.

**Other setup options.** For a standalone Worker without an installation ID, create a private R2 Standard bucket in Cloudflare, open **Workers & Pages → your agent Worker → Bindings**, add an R2 binding named `FILES` and deploy. Keep the binding in your deployment configuration. Return to Settings and select **Check storage**.

For later updates, open **Settings → About** and copy `npx create-talorys@latest update`. Run it in the original directory containing `talorys.json`. If you moved computers, copy that directory from the original machine or restore it from your backup first. Use an installer version that supports in-app setup. It checks the active Worker version before deployment and records the connected bucket in the local manifest.

### Adjust storage limits

From **Files**, select **Files & Storage (R2)**, then expand **Advanced storage limits**. Edit the storage cap in decimal GB, daily Class A and B operation limits, or daily extraction count. Select **Save** to apply the changes. **Restore defaults** fills in the original limits for review before saving. It leaves upload and automatic extraction preferences unchanged.

The daily counters use UTC. Talorys reserves 250 Class A operations for cleanup. The form requires at least 252 so a fresh daily budget can accommodate an upload. Setting extractions to zero pauses new extraction jobs. Lower limits can block new work without deleting existing files.

### API token permissions (if not using browser OAuth)

When using `CLOUDFLARE_API_TOKEN` to provision or update an installation with Files enabled, add:
- `Account › Workers R2 Storage › Edit`

*(Installations without Files do not need R2 permissions.)*

### One-Worker standalone deployment (`wrangler.standalone.jsonc`)

Files is commented out by default in `apps/agent/wrangler.standalone.jsonc`. To opt in:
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
- **Authoritative metadata** lives in your Durable Object SQLite database (Migrations 20–23): virtual folders, immutable versions, upload sessions/attempts, durable restore attempts (`tal_file_restore_attempts`), background jobs, cleanup queue, extracted FTS5 chunks, usage/ops ledgers, export pins, conversation document privacy flags, restore targets, and multipart backup export/import staging tables with catalog-epoch invalidation triggers.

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

- **Uploads**: `POST /api/files/uploads` (idempotent capacity reservation) → `PUT /api/files/uploads/:id/content` (pre-claim body/stream validation followed by raw binary streaming with exact byte-length enforcement, incremental SHA-256 hashing, and magic-byte sniffing) → `POST /api/files/uploads/:id/complete` (atomic commit). SQLite transactions never remain open across R2 network I/O.
- **Deterministic attempt settlement**: Missing, empty, invalid, or already-locked request bodies are rejected before claiming an upload or restore attempt (preserving reservations and daily op budgets so clients can legitimately retry). Potentially throwing stream initialization runs inside the protected `try/catch` lifecycle: synchronous init failures deterministically settle the attempt to `failed` immediately without waiting for background lease expiration, release active transfer slots and readers/writers cleanly, avoid duplicate quota adjustments, and enqueue R2 cleanup only if an R2 `put()` actually started.
- **Backup binary restores**: Follow the same durable lifecycle via `tal_file_restore_attempts` — validating the manifest, reserving storage/transfer/daily-op capacity, pre-validating request streams, claiming a fenced restore attempt before R2 I/O, streaming verified bytes to a unique installation-scoped key, verifying SHA-256 (`FILES_CHECKSUM_MISMATCH`) and exact length, committing the immutable version atomically, and durably scheduling cleanup only for objects that may exist in R2.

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

## Availability & Files-Disabled Capability Matrix

- **Unconfigured (`FILES` binding absent)**: Core Talorys works normally on Workers Free. The **Files** nav item stays hidden; visiting `/files` directly or opening **Settings → Integrations → Files & Storage** displays the [R2 activation guide](#connect-storage-from-settings). File write routes return `503 FILES_NOT_CONFIGURED`.
- **Configured & enabled (`settings.files.enabled = true`)**: Full Files library, uploads, extraction, workspace links, chat attachments, and read-only AI file tools are available.
- **Configured & disabled (`settings.files.enabled = false`)**: Turning off **Allow new uploads & processing** in **Settings → Integrations → Files & Storage** never deletes your R2 bucket or stored data:
  - **Allowed**: browsing files/folders, downloading originals, legacy & multipart v2 backup export, pin management, moving to Trash, restoring from Trash, permanent purge, and background orphan cleanup.
  - **Blocked (`403 FILES_DISABLED`)**: new uploads, file replacements, document extraction, non-metadata-only binary restores, chat attachments, and AI file tools.
- **Automatic text extraction** (`settings.files.autoExtract`) remains a separate opt-in toggle under **Settings → Integrations → Files & Storage**.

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
2. **Complete Files & binary backup** (`Settings → Integrations → Files & Storage` or streaming CLI): Portable versioned manifest with SHA-256 checksums plus immutable version binaries (`<version_id>.bin`).

### Bounded multipart backup format (v2) & v1 compatibility

Maximum-size libraries (up to 10,000 files, 20,000 versions, and 2,000-character multibyte descriptions) can exceed the 25 MiB `BACKUP_MAX_BYTES` single-request limit. Talorys therefore uses a bounded, cursor-based **v2 multipart Files backup format** while preserving full backward compatibility with legacy **v1 single-manifest** backups:

- **Index file (`talorys-files-manifest.json`, `version: 2`, `format: "talorys-files-manifest"`)**: Contains `snapshot_id`, `exported_at`, `app_version`, `metadata_only`, `part_max_bytes`, `total_parts`, aggregate `totals`, ordered `parts` descriptors (`part_index`, `part_id`, `filename`, `byte_length`, `sha256`, `records_sha256`, per-part `counts`), and overall `manifest_sha256`.
- **Bounded part files (`talorys-files-manifest-part-0001.json`, …, `format: "talorys-files-manifest-part"`)**: Split strictly by actual serialized **UTF-8 byte length** (default 4 MiB target, hard ceiling 8 MiB — safely below the 25 MiB `BACKUP_MAX_BYTES` request body cap), never by character count. Each part is streamed from SQLite via bounded keyset cursors (`O(1)` Worker memory) without buffering the full library manifest.
- **Snapshot consistency (`tal_file_catalog_epoch`)**: SQLite triggers increment a monotonic catalog epoch on mutations to folders, files, versions, or links. If the library changes mid-export, subsequent part reads abort with `409 FILES_EXPORT_SNAPSHOT_CHANGED` and release the export pin so backups never mix inconsistent states.
- **Export pinning & renewal**: Starting a v2 export session (`POST /api/files/backup/export/sessions`) pins all ready versions in a single SQL statement for 2 hours, preventing concurrent purges mid-transfer. Long-running backups renew active pins via `POST /api/files/backup/pins/:id/renew` (up to a 24-hour maximum lifetime); pins and abandoned sessions are released explicitly in `finally` blocks and expired automatically by `runFileJobs`.
- **Resumable, idempotent staged import**:
  1. `POST /api/files/backup/import/sessions` validates the v2 index structure and `manifest_sha256` and creates (or resumes) an isolated staging session for `snapshot_id`.
  2. `PUT /api/files/backup/import/sessions/:sessionId/parts/:partIndex` verifies exact UTF-8 byte length, raw `sha256`, `records_sha256`, and counts, and stages records into isolated `tal_file_import_*` tables. Duplicate uploads with identical bytes are idempotent; failed or missing parts can be retried individually without restarting.
  3. `POST /api/files/backup/import/sessions/:sessionId/commit` validates all cross-part relationships (folder parents/cycles/depth, file folders, version ownership, current-version pointers, global file/version caps) before committing in bounded 250-row batches — incomplete or invalid imports never mutate live library data or replace valid local versions.
  4. `GET /api/files/backup/import/sessions/:sessionId/pending` paginates versions awaiting binary upload (`PUT /api/files/backup/import/objects/:versionId`), verifying exact size and SHA-256 on every binary.
- **Legacy v1 compatibility**: Existing v1 single-file manifests remain directly importable via `POST /api/files/backup/import/manifest` in both the browser and CLI. Legacy `POST /api/files/backup/export` rejects libraries whose serialized metadata exceeds `BACKUP_MAX_BYTES` with `413 FILES_BACKUP_TOO_LARGE` and directs clients to the v2 multipart endpoints.

### Bounded-memory export & restore procedures

- **Streaming directory export (modern desktop browsers)**: Uses the progressive File System Access API (`showDirectoryPicker`) to stream multipart manifest files and **one binary at a time** directly to disk with incremental SHA-256 verification and `O(1)` browser memory, supporting cancellation and partial retries. In Settings, multi-select `talorys-files-manifest.json` + `talorys-files-manifest-part-*.json` (or legacy v1 `manifest.json`) and then choose `<version_id>.bin` files to restore; failed or missing parts can be retried without restarting.
- **Conservative browser fallback**: In browsers without File System Access API support, sequential individual downloads are capped at **256 MiB total / 50 files** (releasing each temporary Blob before fetching the next). For larger libraries use the streaming CLI below for a complete backup. **Download metadata manifest only** starts a separate export without the originals. Allow multiple downloads and keep the index and every numbered JSON part together. To restore, select all the JSON files together and choose **Restore metadata only**. A metadata-only export can be imported while uploads are off. For a full backup, enable uploads before starting either restore action.
- **Streaming CLI (recommended for large libraries up to 10,000 files / 20,000 versions / 8 GB+)**:
  ```bash
  npx create-talorys@latest backup-files --url https://<your-site>.pages.dev --out ./talorys-files-backup
  npx create-talorys@latest restore-files --url https://<your-site>.pages.dev --from ./talorys-files-backup
  ```
  Exports bounded multipart metadata parts and streams one binary at a time directly to/from disk with SHA-256 verification and automatic pin renewal, resumes cleanly by skipping already-verified local files and already-uploaded restore parts, and always releases export pins on completion, cancellation, or error.

### Reusing a backup folder

When Settings finds an existing manifest in the selected folder, it creates a new `talorys-files-<uuid>` subfolder and displays its name. Retry failed downloads in that same subfolder. Restore from a single snapshot at a time.

The CLI reuses verified binaries and writes new metadata parts under unique names. On a repeat export, it replaces the main manifest only after a complete, verified run. A failed, cancelled or partial refresh leaves the previous manifest usable, even with `--allow-partial`. If an existing binary cannot be verified, choose a fresh `--out` folder. Only the parts listed in the current manifest are needed for restore. Use separate folders to retain multiple independently restorable snapshots.

### Completion semantics & CLI exit codes

Both the CLI and web UI share an explicit completion classifier (`complete` | `partial` | `failed`). A run is labeled **complete** only when every required metadata part and binary was processed, verified, or legitimately reused with zero unresolved integrity failures or conflicts.

| Status | CLI exit code | Meaning |
| --- | --- | --- |
| `complete` | `0` | All required metadata parts and binaries verified or legitimately reused |
| `failed` | `1` | Hard error, invalid/corrupted manifest or parts, or zero-progress transfer failure |
| `partial` | `2` | Incomplete run with missing binaries, checksum/size errors, unresolved conflicts, skipped links, or interruption |

- Pass `--allow-partial` to `backup-files` or `restore-files` in automation scripts that intentionally accept `partial` results with exit code `0`. Warnings remain visible, the operation is still labeled `partial` (never `complete`), and `failed` runs still exit `1`.
- Reports distinguish all nine outcome categories: **known missing source binaries**, **unexpected missing R2 objects (HTTP 404)**, **missing local restore binaries**, **failed transfers**, **SHA-256/size mismatches**, **version conflicts**, **skipped/unresolved entity links**, **cancelled operations**, and **reused versions**.

### Additional integrity guarantees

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

Real-account Cloudflare tests require explicit credentials and authorization (they never run silently in CI or unit tests). By default `npm run test:smoke` verifies a fresh Workers Free installation without Files (`configured: false`); set `TALORYS_SMOKE_FILES=1` to also exercise `enable files --yes --accept-r2-billing`, upgrade preserving bucket, upload, byte-for-byte & byte-range download, replace, task/project links, native extraction, optional Workers AI conversion, scoped chat, trash/restore, purge, accounting, and backup/restore:

```bash
CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_ACCOUNT_ID=... \
TALORYS_SMOKE_FILES=1 \
TALORYS_SMOKE_CLEANUP=1 \
npm run test:smoke
```

Add `TALORYS_SMOKE_AI=1` to also exercise live Workers AI document conversion (`toMarkdown()`) and a streamed chat turn. Disposable uniquely named resources are cleaned up when `TALORYS_SMOKE_CLEANUP=1` is set (and the smoke script prints exact resource names and cleanup commands if left intact for inspection).
