# create-talorys

Deploy [Talorys](https://github.com/rociiu/talorys) — a private, single-user AI
agent — into **your own Cloudflare account** with one command:

```bash
npx create-talorys@latest
```

The installer signs you in to Cloudflare (browser OAuth), asks for an agent name
and an owner password, then deploys a private Worker with a SQLite Durable
Object, configures secrets, deploys the Cloudflare Pages frontend with a service
binding, verifies the live deployment and prints your `pages.dev` URL. Optional
private R2 Files storage can be enabled during install (`--files`) or later in
**Settings → Integrations → Files & Storage** or via `enable files`.

It ships its own Wrangler and prebuilt artifacts, so no build tools are needed.

| Chat | Tasks |
| --- | --- |
| ![Chat](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/chat.png) | ![Tasks](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/tasks.png) |
| **Memory** | **Automations** |
| ![Memory](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/memory.png) | ![Automations](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/automations.png) |

## Cloudflare access and recovery

Use Node.js 22.12 or later. The bundled Wrangler supports browser OAuth,
`CLOUDFLARE_API_TOKEN`, and existing global API key/email pairs
(`CLOUDFLARE_API_KEY` and `CLOUDFLARE_EMAIL`). Prefer a scoped token with
Workers Scripts and Pages edit access, Workers AI read and Account Settings
read. R2 edit access is only needed for optional Files. Proxy networks can
use `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and lowercase equivalents.
Set `NODE_EXTRA_CA_CERTS` before startup if a private CA is required.

The installer creates an empty private Worker, verifies its ID and URL
settings around deployment, and records its ID in `talorys.json`. Checks
sample configuration at each step. Keep this file when upgrading or resuming
an interrupted setup. Run `doctor` to inspect URL settings. For a pinned
Worker, `update --disable-worker-urls` explicitly disables workers.dev and
Preview URLs before updating. Older installations without an ID can disable
both in Cloudflare’s dashboard before the first update. See the
[deployment guide](https://github.com/rociiu/talorys/blob/main/docs/deployment.md).

Pages creation also records a recovery marker and pins the project ID alongside
the original URL. Retry in the same directory. Legacy manifests pin identities
after checking the account, deployment, service binding and domain. If a pending
marker is missing, use `--confirm-pages-id <id>` only after independently
verifying the interrupted project. Stop on any identity mismatch. Keep the
manifest, credentials and Files bucket. A sibling lock prevents concurrent
changes through local path aliases. Confirm the installer and Wrangler have
exited before clearing a stale lock. Separate copies or machines are independent.

**Release note.** The repository's ws override does not propagate to npm
consumers. See the deployment guide for the outstanding Wrangler/Miniflare
WebSocket dependency and standalone audit procedure.

## Commands

| Command | Description |
| --- | --- |
| `npx create-talorys@latest [dir]` | Install or resume setup (Cloudflare Workers Free by default; pass `--files` to opt in to optional R2 storage) |
| `npx create-talorys@latest update` | Update in place (preserves existing data, secrets, and Files choice) |
| `npx create-talorys@latest enable files` | Enable optional private R2 Files storage on an existing installation |
| `npx create-talorys@latest backup-files` | Stream a complete bounded multipart, SHA-256 verified Files backup to a local directory |
| `npx create-talorys@latest restore-files` | Stream a multipart (or legacy v1) Files backup back into Talorys with resumable parts and SHA-256 verification |
| `npx create-talorys@latest status` | Show deployment info and health |
| `npx create-talorys@latest doctor` | Diagnose common problems |
| `npx create-talorys@latest reset-password` | Set a new owner password (signs out all devices) |

### Optional Files (R2) provisioning

**Cloudflare requires a payment method to activate R2 even on the free tier.** You can skip Files during installation or choose **Update without Files** during an upgrade. To enable it later, run `npx create-talorys@latest enable files` in the folder containing `talorys.json` or open **Settings → Integrations → Files & Storage**.

To connect without a terminal, open **Settings → Integrations → Files & Storage → Set up without a terminal (private OAuth)** on your HTTPS installation. Register a private client in your hosting account using the redirect URL and permissions shown. Paste only the client ID, acknowledge R2 charges and select **Authorize with Cloudflare**. You need an active R2 subscription. The next update detects the connected bucket on the active Worker and records it in `talorys.json`.

Default installs and unattended updates do not require Cloudflare R2 or an R2
billing acknowledgment. Opting in (`--files` on install, choosing **Update with
Files** interactively, or running `enable files`) requires an active Cloudflare
R2 subscription and explicit billing acknowledgment (or `--accept-r2-billing`
unattended). Declining billing or encountering an R2 permission denial during
first-time setup lets deployment continue without Files. Previously provisioned
R2 buckets are always preserved on update (never deleted even with `--no-files`)
and fail closed if missing in Cloudflare.

### Backup & restore exit codes

`backup-files` and `restore-files` use explicit completion semantics:

- `0` — **Complete**: every required metadata part and binary was processed, verified, or legitimately reused (or **Partial** when `--allow-partial` is passed explicitly; warnings are still shown and partial runs are never labeled complete).
- `1` — **Failed**: hard error, invalid/corrupted manifest or parts, or zero-progress transfer failure.
- `2` — **Partial**: incomplete run with missing binaries (known missing source, unexpected 404, or missing local `.bin`), checksum/size mismatches, unresolved version conflicts, skipped links, or interrupted transfer. Re-run to resume cleanly.

Options: `--dir <path>`, `--account-id <id>`, `--name <agent name>`, `--semantic` / `--no-semantic`, `--files` / `--no-files`, `--accept-r2-billing`, `--url <site url>`, `--out <dir>`, `--from <dir>`, `--allow-partial`, `--yes`.
Environment: `TALORYS_OWNER_PASSWORD` (non-interactive), `CLOUDFLARE_API_TOKEN`.

Re-running is idempotent: existing resources are reconciled, existing passwords
are kept, and data is never deleted. The local `talorys.json` manifest contains
no secrets.

Installer error details mask Authorization headers and token/key values, including
quoted values with escaped quotes.

MIT licensed.
