# create-talorys

Deploy [Talorys](https://github.com/rociiu/talorys) — a private, single-user AI
agent — into **your own Cloudflare account** with one command:

```bash
npx create-talorys@latest
```

The installer signs you in to Cloudflare (browser OAuth), asks for an agent name
and an owner password, then deploys a private Worker with a SQLite Durable
Object, configures secrets, deploys the Cloudflare Pages frontend with a service
binding, verifies the live deployment and prints your `pages.dev` URL.

It ships its own Wrangler and prebuilt artifacts, so no build tools are needed.

| Chat | Tasks |
| --- | --- |
| ![Chat](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/chat.png) | ![Tasks](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/tasks.png) |
| **Memory** | **Automations** |
| ![Memory](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/memory.png) | ![Automations](https://raw.githubusercontent.com/rociiu/talorys/main/docs/screenshots/automations.png) |

## Commands

| Command | Description |
| --- | --- |
| `npx create-talorys@latest [dir]` | Install (skips R2 by default; pass `--files` to opt in), or safely resume an interrupted install |
| `npx create-talorys@latest update` | Update in place (defaults to **Update without Files**; opt into Files with explicit R2 billing confirmation) |
| `npx create-talorys@latest enable files` | Provision and bind the optional Cloudflare R2 Files bucket on an existing installation |
| `npx create-talorys@latest backup-files` | Stream a complete SHA-256 verified Files backup one file at a time to a local directory |
| `npx create-talorys@latest restore-files` | Stream a complete Files backup back into a Talorys installation with SHA-256 verification |
| `npx create-talorys@latest status` | Show deployment info and health |
| `npx create-talorys@latest doctor` | Diagnose common problems |
| `npx create-talorys@latest reset-password` | Set a new owner password (signs out all devices) |

Interactive updates default to **Update without Files** so ordinary upgrades never create a Cloudflare R2 bucket unexpectedly. Choosing **Update with Files** displays the Cloudflare R2 disclosure (Workers Free plan vs. required R2 subscription, included monthly allowances, and potential account-wide overage charges) and asks for an explicit affirmative confirmation before creating a private R2 bucket. Existing provisioned buckets are preserved automatically on updates (and fail closed if missing). You can also enable Files later with `npx create-talorys@latest enable files`.

For unattended upgrades, `update --yes` keeps the existing storage setup and `update --yes --accept-r2-billing` enables Files. Fresh installations only provision Files with `--files` (plus `--accept-r2-billing` when combined with `--yes`).

Options: `--dir <path>`, `--account-id <id>`, `--name <agent name>`, `--files`, `--accept-r2-billing`, `--url <site url>`, `--out <dir>`, `--from <dir>`, `--yes`.
Environment: `TALORYS_OWNER_PASSWORD` (non-interactive), `CLOUDFLARE_API_TOKEN`.

Re-running is idempotent: existing resources are reconciled, existing passwords
are kept, and data is never deleted. The local `talorys.json` manifest contains
no secrets.

Installer error details mask Authorization headers and token/key values, including
quoted values with escaped quotes.

MIT licensed.
