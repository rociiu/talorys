# Talorys Files & Connected Workspace (Optional)

Talorys Files adds an optional, private personal file library backed by **Cloudflare R2 Standard** storage inside your own Cloudflare account.

Files are **independent workspace entities** — upload once and link across tasks, projects, notes, chat conversations, and AI task plans without duplicating binaries. Deleting a task, note, project, or conversation removes only its link; the file stays safely in your library until you explicitly trash and permanently purge it.

---

## Optional by Design & Cloudflare R2 Billing Disclosure

Default Talorys installations remain unchanged: **no R2 bucket is created and no R2 subscription is required** unless you explicitly opt in. Without a `FILES` R2 binding, all other Talorys features work identically, Files stays out of primary navigation, and Settings → Integrations explains how to opt in.

> **Important Cloudflare R2 disclosure:**
> - Cloudflare R2 requires an **active R2 subscription** on your Cloudflare account, even when your usage stays within Cloudflare's included monthly allowances (10 GB-month storage, 1 million Class A operations, 10 million Class B operations for R2 Standard).
> - Allowances are **account-wide**, not per bucket or per Talorys installation. Usage exceeding Cloudflare's included allowances may incur Cloudflare charges. **Talorys cannot guarantee a zero Cloudflare bill.**
> - Local meters shown in Talorys are conservative local estimates — always check the Cloudflare R2 dashboard for authoritative account-level billing and quota usage.

---

## Enabling Files

### With `create-talorys` (recommended)

On a fresh installation:

```bash
npx create-talorys@latest --files
```

For an existing installation, run the normal update from the directory containing `talorys.json`.

```bash
cd talorys
npx create-talorys@latest update
```

At the upgrade confirmation, review the R2 disclosure and press Enter on **Update with Files**. The installer creates the private bucket and binds it to the existing agent in this deployment. Open Files after the update finishes. Your existing data, password and sessions stay in place.

**Update without Files** saves your preference for future updates. You can change your choice later with `npx create-talorys@latest enable files`. If the initial bucket check fails or Cloudflare denies permission to create a bucket, the interactive update continues without Files and warns you. Check your R2 subscription and permissions, then retry the update.

For unattended upgrades, explicitly accept the R2 disclosure to include Files. Using `--yes` alone preserves the current storage setup.

```bash
npx create-talorys@latest update --yes --accept-r2-billing
```

What the installer does:
1. Displays the Cloudflare R2 subscription and overage disclosure and waits for explicit confirmation.
2. Checks that the intended bucket name (`talorys-<installation-id>-files`) is available, then records the creation attempt in `talorys.json` before requesting creation. Retrying a rejected name collision still requires a free name.
3. Refuses to silently adopt an unrelated pre-existing bucket name.
4. Creates one private R2 Standard bucket (`r2_buckets` binding `FILES`) attached **only** to the private agent Worker — never to Cloudflare Pages.
5. On future `npx create-talorys@latest update` runs, preserves the Files binding and **fails closed** if the recorded bucket is missing (never silently creating an empty replacement).
6. Never runs delete commands against your bucket or files.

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

## Storage Architecture & Managed Prefix

- **Binaries** live in your private R2 Standard bucket strictly under the installation-scoped prefix:
  - Originals: `talorys/<installation_id>/originals/<file_id>/<version_id>/<attempt_id>`
  - Derived extracted Markdown: `talorys/<installation_id>/derived/<version_id>/<generation>/<artifact_id>`
- Object keys are server-generated UUID paths — never derived from user filenames or folders.
- **Metadata, virtual folders, immutable versions, upload state, typed entity links, extracted FTS5 chunks, quota ledgers, and background job queues** live in your Durable Object SQLite database (Migration 20).
- **Durable 3-step uploads**: `POST /api/files/uploads` (idempotent reservation) → `PUT /api/files/uploads/:id/content` (raw binary streaming with exact byte-length verification, incremental SHA-256 hashing, and magic-byte sniffing) → `POST /api/files/uploads/:id/complete` (atomic commit). SQLite transactions never remain open across R2 network I/O.
- **Background jobs**: Extraction, purge deletion, orphan cleanup, 30-day Trash expiration, and daily prefix reconciliation run through a coalesced Agents SDK scheduler (`runFileJobs`) — never calling Durable Object `setAlarm()` directly.

---

## Built-In Guardrails & Limits

| Limit | Default | Notes |
| --- | --- | --- |
| Managed storage cap | 8 GB | Configurable in Settings (up to 100 GB ceiling) |
| Single file upload size | 50 MiB | Enforced via streaming byte count |
| Document extraction input | 10 MiB | Larger files still upload & download safely |
| Canonical extracted UTF-8 Markdown | 512 KiB / version | Clean UTF-8 truncation marks `ready_partial` |
| Indexed chunks per version | 128 chunks | ~1,600 chars/chunk with 160-char overlap |
| Aggregate SQLite FTS5 index cap | 64 MiB | Separate from R2 quota; originals remain downloadable if full |
| Total files / retained versions | 10,000 / 20,000 | Includes Trash until purged |
| Concurrent active uploads | 3 | Queue concurrency matches server cap |
| Daily upload transfer cap | 500 MiB / UTC day | Attempted/reserved bytes |
| Daily extraction jobs | 10 / UTC day | Configurable up to 100 |
| Daily R2 op local estimates | 10K Class A / 50K Class B | Keeps 250-op reserve so cleanup never stalls |
| Trash retention | 30 days | Auto-purged by scheduled maintenance unless export-pinned |
| Max folder depth | 16 levels | Empty-only folder deletion; cycle-checked |
| Chat attachments per message | 5 files | Pinned to immutable `version_id` |

---

## Format Policy Matrix

MIME types are sniffed from magic bytes on the first 4 KiB during upload rather than trusting browser-supplied headers or file extensions.

| Category | Examples | Storage & Download | Safe In-App Preview | Document Extraction |
| --- | --- | --- | --- | --- |
| Plain text & structured text | `.txt`, `.csv`, `.tsv`, `.json`, `.log` | Yes | Plain text (up to 512 KiB) | Native UTF-8 (no AI call) |
| Markdown | `.md`, `.markdown` | Yes | Sanitized Markdown (no raw HTML) | Native UTF-8 (no AI call) |
| Safe raster images | `.png`, `.jpg`, `.webp` | Yes | Authenticated `blob:` image | Optional Workers AI (`toMarkdown()`) with consent |
| Office & PDF documents | `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods` | Yes | Download / extracted text view | On-demand Workers AI (`toMarkdown()`) with consent |
| Active / executable / markup | `.html`, `.svg`, `.js`, `.php`, `.exe`, `.zip` | Yes (attachment only) | **Never rendered inline** | Disabled (`415 Unsupported Media Type`) |
| Arbitrary binaries | Any other format | Yes (attachment only) | Download only | Disabled |

Spoofed HTML or SVG uploaded with a `.txt` or `.png` extension is detected during magic-byte inspection, forced to `preview_kind: "none"`, and served strictly as `application/octet-stream` with `Content-Disposition: attachment`.

---

## Connected Workspace & Document Q&A

- **Tasks**: Attach existing files or upload directly in the task editor; `POST /api/tasks` also supports atomic `file_ids`.
- **Projects**: Attach reference files directly to a project; project views surface linked file counts and one-click preview/download.
- **Notes**: Attach files and insert stable internal Markdown links (`talorys-file://<file-uuid>`), which open the file inside Talorys rather than exposing external URLs.
- **Chat**: Attach up to 5 files per message or scope a turn to a project (`project_id`).
  - Explicit attachments and up to 10 active project file versions are deduplicated by version and saved on the user message (`tal_message_files`) pinned to their exact `version_id`. Retrying a failed turn uses the original pinned version and reports if a file was later trashed or purged rather than silently substituting a newer version.
  - Excerpts are fetched strictly from explicitly attached or scoped project versions using FTS5 BM25 ranking within a tight token budget (at most 1,500 tokens and 25% of remaining context).
  - Model citations (`[S1]`, `[S2]`, …) are validated server-side against the supplied excerpts; fabricated citations are dropped before persistence.
  - **Prompt-injection & exfiltration defenses**: On document-reading turns, all outbound tools (`web_search`, `mcp_*`) and `autoMemory` are automatically disabled, and excerpts are explicitly framed as untrusted data.
  - Four bounded, read-only file tools (`search_files`, `get_file_info`, `search_document_content`, `read_document_excerpt`) are registered in interactive chat only (never in scheduled automations) and never expose raw R2 keys.
- **Interactive Task Plans**: `propose_task_plan` supports optional `source_files`. Confirming a plan validates all source files inside the SQLite transaction (blocking confirmation if any source was trashed or purged) and atomically links all created tasks (and any newly created project) to those files.

---

## Versioning, Trash & Permanent Purge

- **Replace file** creates a new immutable version (`version_number + 1`) gated by optimistic concurrency (`expected_file_revision`). Prior versions remain accessible and historical chat citations stay pinned to the version originally referenced.
- **Move to Trash** hides a file from active views, unpublishes its search chunks immediately, and blocks downloads and new links. **Restore** reinstates the file cleanly.
- **Permanent Purge** requires explicit confirmation (`"PURGE"`), the current revision, and (optionally) the expected live link count (`expected_link_count`) so concurrent link additions are surfaced before deletion. Purge removes R2 originals and derivatives, frees storage quota, and anonymizes historical chat attachment references without retaining purged filenames. Active export pins block purge until the export completes or expires.

---

## Security & Browser Privacy

- **Owner cookie session only**: All `/api/files/*`, `/api/folders/*`, and `/api/{tasks,projects,notes}/:id/files*` routes require an authenticated owner cookie session plus CSRF (`x-talorys-request: 1`) and `Origin` checks. Personal access tokens (`tal_…`) and webhook sources are explicitly denied (`403`).
- **Private delivery**: No public R2 bucket access, no `r2.dev` URLs, and no presigned URLs. All downloads stream through authenticated Worker routes supporting `GET`, `HEAD`, and single byte ranges (`206` / `416`), with `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, and RFC 5987 sanitized `Content-Disposition: attachment`.
- **Zero browser file persistence**: File binaries are never stored in `localStorage`, `IndexedDB`, or the service-worker cache (`/sw.js`). Temporary `blob:` URLs created for downloads or image previews are revoked on dialog close, unmount, and sign-out, and the in-memory upload queue is cleared on sign-out.

---

## Complete Backup & Restore

Standard workspace JSON backups (`Settings → Privacy → Download backup`) remain portable metadata archives and **never** contain binary file bytes, raw R2 keys, or credentials. Untrusted workspace backup imports also ignore `settings.files` overrides.

For complete binary portability, use **Settings → Integrations → Files & Storage → Complete Files backup & restore**:

1. **Export**: Requests `GET /api/files/backup/manifest?pin=1` (creating a temporary 2-hour export pin so concurrent purges cannot drop files mid-export), downloads each ready version binary via `GET /api/files/backup/objects/:versionId` with `X-Content-SHA256` verification, and releases the export pin when finished.
2. **Restore (complete or cross-installation)**:
   - Stage 1 (`POST /api/files/backup/import/manifest`) imports folders, files, links, and version metadata idempotently. Missing versions start in `missing` state; versions already verified locally are reused. The response lists the exact version IDs awaiting binaries.
   - Stage 2 (`PUT /api/files/backup/import/objects/:versionId`) streams each binary, verifies exact byte length and SHA-256 digest against the manifest (rejecting tampered files), writes under fresh server-generated managed keys for the target installation, and transitions versions to `ready`. The restore summary separates new restores, reused versions, missing binaries, failed uploads and conflicts. A partial restore keeps the manifest selected for retry.
3. **Metadata-only restore**: Restoring a manifest without binary files cleanly marks files/versions `missing` without breaking workspace links or UI navigation.

---

## Operations, Diagnostics & Verification Notes

In **Settings → Integrations → Files & Storage**:
- **Check storage** runs an owner-only bounded `list({ limit: 1 })` check against your R2 bucket (no AI inference) and reports reachability and latency.
- **Reconcile** scans your installation prefix (`talorys/<installation_id>/`) in bounded pages, flagging unknown orphan objects and spot-checking ready versions for missing R2 objects — without ever touching keys outside the installation prefix or blindly adopting unknown objects.
- **Failed background jobs** can be inspected and manually retried.

### Verification scope
Automated Vitest (shared schemas, Workers/Durable Object SQLite integration, security/PAT/CSRF enforcement, R2 adapter & fault injection, document extraction, AI retrieval & citation validation, complete backup/restore, `create-talorys` provisioning/recovery, web unit tests) and Playwright E2E tests validate this implementation locally. Before tagging a production release that advertises live R2 Free-tier behavior, operators should also execute a manual real-account Cloudflare Free-plan R2 smoke check (bucket creation via **Update with Files**, 50 MiB upload/range download, real `env.AI.toMarkdown()` PDF conversion, and cross-installation backup/restore).
