# create-talorys

Deploy [Talorys](https://github.com/rociiu/talorys) — a private, single-user AI
agent — into **your own Cloudflare account** with one command:

```bash
npx create-talorys@latest
```

The installer signs you in to Cloudflare (browser OAuth), asks for an agent name
and an owner password, then deploys a private Worker with a SQLite Durable
Object and a private R2 bucket, configures secrets, deploys the Cloudflare Pages frontend with a service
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
| `npx create-talorys@latest [dir]` | Install or resume setup with private R2 storage |
| `npx create-talorys@latest update` | Update in place and verify or provision Files storage |
| `npx create-talorys@latest backup-files` | Stream a complete SHA-256 verified Files backup one file at a time to a local directory |
| `npx create-talorys@latest restore-files` | Stream a complete Files backup back into a Talorys installation with SHA-256 verification |
| `npx create-talorys@latest status` | Show deployment info and health |
| `npx create-talorys@latest doctor` | Diagnose common problems |
| `npx create-talorys@latest reset-password` | Set a new owner password (signs out all devices) |

Files is always enabled. New installs and upgrades without storage require an active Cloudflare R2 subscription and billing acknowledgment. For unattended setup, pass `--yes --accept-r2-billing`. Later updates reuse the existing bucket. If R2 setup or verification fails, deployment stops.

Options: `--dir <path>`, `--account-id <id>`, `--name <agent name>`, `--accept-r2-billing`, `--url <site url>`, `--out <dir>`, `--from <dir>`, `--yes`.
Environment: `TALORYS_OWNER_PASSWORD` (non-interactive), `CLOUDFLARE_API_TOKEN`.

Re-running is idempotent: existing resources are reconciled, existing passwords
are kept, and data is never deleted. The local `talorys.json` manifest contains
no secrets.

Installer error details mask Authorization headers and token/key values, including
quoted values with escaped quotes.

MIT licensed.
