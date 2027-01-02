# Troubleshooting

Start with:

```bash
npx create-talorys@latest doctor
```

## Installation

**The installer cannot confirm Worker privacy.** Verify the active Cloudflare
account, proxy and trusted CA. Renew expired OAuth with `wrangler login` or
check token permissions. Never paste credentials into an issue. For an
enabled URL, open **Workers & Pages → your agent Worker → Settings → Domains
& Routes** and disable workers.dev and Preview URLs. With a recorded Worker ID
you can authorize this change using `npx create-talorys@latest update
--disable-worker-urls`. Run `doctor` again. It only inspects the deployment.

**Worker ID or Pages project differs.** Stop and check the account and original
directory. Restore the matching manifest from backup. Do not remove its ID,
delete the Worker or create a replacement. A matching name and URL cannot validate a
replacement. Never remove identity fields or reset credentials to force an update.

**Interrupted Pages creation.** Rerun the same command in the original directory.
The installer verifies a pending marker against the selected Cloudflare account.
If the marker is missing, check the creation time, project ID, account, name
and pages.dev domain independently in Cloudflare against your original setup.
Only when certain that this is your interrupted project, rerun the installation
with `--confirm-pages-id <verified-id>`. This permits deploying over that project.
`--yes` alone cannot authorize it. A conflicting marker or pinned ID cannot be
overridden. If ownership remains unclear, stop and seek maintainer help.
Keep the original Worker, Pages project, namespace, R2 bucket and secrets intact.

**Setup interrupted or another operation is running.** Retry in the original
directory. If a sibling lock remains, check the PID in its marker file and confirm all related Wrangler
processes have stopped before removing only that lock. Incomplete owner
credentials cause a 503 until configured. The sign-in screen retries
automatically and also offers Retry. If a required secret or half a Web Push
key pair is missing from an existing deployment, restore it before updating.

**The browser login does not open / times out.** Copy the URL Wrangler prints
into a browser. In SSH or containers, set `CLOUDFLARE_API_TOKEN` instead.

**"Multiple Cloudflare accounts are available."** Pass `--account-id <id>` in
non-interactive mode.

**"…lacks a required permission."** You need to be able to edit Workers and Pages
in the chosen account (plus R2 storage only when enabling optional Files; see [deployment.md](deployment.md#permissions)).

**"The deployment did not pass its health checks yet."** New `pages.dev` sites
can take a few minutes to get DNS and certificates. Re-run the same command;
it resumes without duplicating anything.

**"…already exists and is not a Talorys installation."** Choose another
directory with `--dir`. The installer never overwrites unrelated folders.

**"SQLite-backed Durable Objects are not available."** Check the account's
Workers settings; SQLite Durable Objects are included on the Free plan.

### Files, R2 setup & backups

**The installer reports R2 permission denied or you decline R2 billing.** Files is optional: during fresh installs and regular updates you can continue without Files and run `npx create-talorys@latest enable files` later once your account has an active R2 subscription and `Account › Workers R2 Storage › Edit` access. For unattended provisioning (`--files` or `enable files`), pass `--yes --accept-r2-billing` (which acknowledges possible charges; it does not activate a subscription).

**A previously configured bucket is missing.** Check the account and bucket name in `talorys.json` against the Cloudflare dashboard. The installer fails closed to protect your existing library and never silently creates a blank replacement bucket. Restore access to the original bucket before retrying the update.

**Files shows setup instructions.** Select **Enable Files** to open the [R2 setup guide](files.md#connect-storage-from-settings) in Settings. After activating R2 in the linked Cloudflare dashboard, run `npx create-talorys@latest enable files` from your installation directory. For a standalone Worker, verify that the `FILES` binding points to your private bucket and redeploy. Then use **Settings → Integrations → Files & Storage → Check storage**.

**`backup-files` or `restore-files` exits with code `2` (partial).** Exit code `2` means metadata or binaries were partially processed, with unresolved issues such as missing source binaries, unexpected R2 HTTP 404s, missing local `.bin` files, SHA-256/size mismatches, version conflicts, or skipped links. Inspect the summary counters and warnings, resolve missing/corrupted files, and re-run the same command to resume idempotently (already-verified files and uploaded manifest parts are skipped). Automation scripts that intentionally accept partial output can pass `--allow-partial` (exit `0` on partial while keeping all warnings; hard failures still exit `1`).

**"Library changed during backup export" (`FILES_EXPORT_SNAPSHOT_CHANGED`).** A file, folder, version, or link changed while a multipart backup export was streaming. Wait for edits to finish and restart the backup to capture a consistent snapshot.

**"Library metadata exceeds single-file export limits" (`FILES_BACKUP_TOO_LARGE`).** Your library's metadata exceeds the 25 MiB single-request limit for legacy v1 export. Use the current Talorys web UI or `npx create-talorys@latest backup-files`, which stream bounded v2 multipart manifest files automatically.

## Using Talorys

**"Your Cloudflare account has used its Workers AI allocation for today."**
The daily free Neuron allocation is exhausted. Chat resumes after the reset;
tasks, notes, memories and reminders keep working. Exact usage is in the
Cloudflare dashboard (Workers AI).

**"Talorys reached its daily limit of N AI requests."** That's Talorys' own
guardrail; raise it in Settings → AI.

**"Too many failed attempts."** Wait 15 minutes, or reset the password with
`npx create-talorys@latest reset-password`.

**Reminders fire at the wrong time.** Check Settings → General → Timezone.
Changing it re-schedules all automations.

**"The configured AI model is not available."** Set a supported Workers AI
model with tool calling in Settings → AI (default `@cf/zai-org/glm-4.7-flash`).

## Development

**`database is locked: SQLITE_BUSY`** — two local runtimes share a state
directory. Stop stray `wrangler` processes; the dev scripts use separate
directories for the Worker and Pages.

**Port already in use** — stop other dev servers on 5173, 8787 or 8788.

## MCP servers

See [Remote MCP servers → Troubleshooting](mcp.md#troubleshooting) for
connection, authentication and tool messages.
