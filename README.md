<div align="center">
  <img src="site/favicon.svg" alt="Talorys logo" width="60" height="60" />

  <h1>Talorys</h1>

  <p><strong>Your personal AI agent. Your own cloud.</strong></p>

  <p>
    <a href="https://rociiu.github.io/talorys/">Website</a> ·
    <a href="#what-talorys-is">Features</a> ·
    <a href="#screenshots">Screenshots</a> ·
    <a href="#how-it-works">Architecture</a> ·
    <a href="#deploy">Deploy</a> ·
    <a href="#local-development">Local Dev</a> ·
    <a href="docs/">Docs</a>
  </p>

  <p>
    <a href="https://www.npmjs.com/package/create-talorys"><img src="https://img.shields.io/npm/v/create-talorys?style=flat-square" alt="Latest create-talorys version on npm" /></a>
    <a href="https://www.npmjs.com/package/create-talorys"><img src="https://img.shields.io/npm/dm/create-talorys?style=flat-square" alt="Monthly npm downloads for create-talorys" /></a>
    <img src="https://img.shields.io/badge/license-MIT-0f766e?style=flat-square" alt="MIT License" />
    <img src="https://img.shields.io/badge/node-%3E%3D22.12-0f766e?style=flat-square" alt="Node.js 22.12+" />
    <img src="https://img.shields.io/badge/cloudflare-Workers%20Free-f38020?style=flat-square" alt="Cloudflare Workers Free Plan" />
    <img src="https://img.shields.io/badge/languages-EN%20%7C%20PL%20%7C%20KO%20%7C%20ZH-334155?style=flat-square" alt="5 Languages" />
  </p>
</div>

<p align="center">
  Talorys is a free, open-source personal AI assistant that runs entirely inside
  <strong>your own Cloudflare account</strong>. It chats with you, remembers what matters,
  manages tasks, notes and projects, and runs reminders and routines on a schedule —
  without any server, database, or account operated by the Talorys developers.
</p>

<p align="center"><em>One person. One Cloudflare account. One command. One personal AI agent.</em></p>

Talorys runs on the Cloudflare Workers Free plan by default. You can skip [Files](docs/files.md) during setup or updates and enable it later in Settings → Integrations. **Cloudflare requires a payment method to activate R2 even on the free tier.**

```bash
npx create-talorys@latest
```

<p align="center">
  Or deploy as a <a href="docs/deployment.md#one-worker-without-pages">single Worker</a> with <a href="https://appflare.dev">Appflare</a>:
</p>

<p align="center">
  <a href="https://appflare.dev/install/talorys/"><img src="https://appflare.dev/badge.svg" alt="Install with Appflare" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/today.png" alt="Talorys Today dashboard" width="900" />
</p>

---

## What Talorys is

### Daily Workspace
- **Today** — a calm daily overview with your focus tasks, overdue and upcoming work, project activity, reminders, and deterministic next-step suggestions. It is the first page you see, uses no AI, and links straight to the relevant task, project, automation, or chat plan.
- **Private chat** — streaming SSE responses, Markdown rendering, clickable tool activity chips, and explicit approval cards before destructive or external actions run.
- **Tasks, notes & projects** — full CRUD in the UI and from chat (*"Add a task to review my project tomorrow"*), a distraction-free Markdown writer with inline todos and focus mode, quick-add due/priority chips, and project pages with actionable task counts instead of estimated percentages. Chat task due dates reject impossible calendar dates, including timestamps with explicit UTC offsets.
- **Interactive AI task planning** — describe a goal (*"Plan the tasks to launch my iOS app next month"*) and Talorys proposes an editable plan card in chat. Review, edit, or remove tasks, pick a project, then confirm: nothing is created until you do, and confirming creates everything at once, exactly once.
- **Note recovery** — when another editor changes the same note, autosave pauses so you can compare your draft with the saved version and choose which to keep. If saving fails when you switch notes or pages, reopen the note in the same tab to copy, restore or discard the draft. Unsaved drafts stay in memory and are lost on reload, closing the tab or signing out.
- **Fast navigation (`⌘K`)** — global Command Palette for jumping to pages, notes, projects, recent chats, and quick actions, paired with a grouped desktop sidebar and a 5-slot mobile bar with a `More` sheet.
- **Private Files & Connected Workspace (optional)** — opt in to a private Cloudflare R2 Standard library (choose **Settings → Integrations → Files & Storage** or pass `--files` on install) to upload files once, organize them in folders, link them across tasks, projects, notes (`talorys-file://`), chat, and task plans without duplicating binaries, run on-demand source-cited document Q&A with durable conversation-level document privacy, and export/restore bounded multipart SHA-256 verified backups in the browser or via the streaming CLI. Default installs require no R2 bucket or R2 subscription (see [docs/files.md](docs/files.md)).

### Memory & Intelligence
- **Durable memory** — personal facts and preferences you can inspect, search, edit, and delete. Only the most relevant memories are sent to the model on each turn.
- **Memory history** — tracks facts that change over time: when you say you sold your car, Talorys asks whether the old one is now a past fact, and with the optional AI check a confident answer resolves it automatically. Unclear conflicts wait for your review. See [docs/memory-history.md](docs/memory-history.md).
- **Semantic recall (optional)** — finds memories by meaning as well as keyword, lists them newest first with their saved date, and lets the agent search tasks, notes, and automations by meaning. Off by default; turn it on with the **Semantic memory recall** switch near the bottom of **Settings → AI**, or install with `--semantic`. See [docs/semantic-recall.md](docs/semantic-recall.md).

### Automation & Integrations
- **Automations** — one-time and recurring reminders, daily task digests, and optional AI routines delivered to a slide-over notification center. Powered by Durable Object alarms, so nothing has to stay online.
- **Event ingestion (webhooks)** — receive authenticated webhooks from GitHub, Home Assistant, iOS Shortcuts, or custom apps inside your own Cloudflare account. Deterministic Trigger → Conditions → Actions rules create tasks, notes, notifications, activity entries, or reviewable memory proposals without requiring AI; optional AI classification is off by default and strictly budgeted. See [docs/event-ingestion.md](docs/event-ingestion.md).
- **Web Push & chat alerts** — reminders, digests, and routines arrive as end-to-end encrypted Web Push notifications on the phones and computers you opt into, even when Talorys is closed (**Settings → General**; on iPhone and iPad, add Talorys to the Home Screen first). Per-device **Chat alerts** also notify you when a reply finishes or needs approval while you're in another window (Talorys must remain open).
- **Remote MCP servers (optional)** — connect remote [MCP](https://modelcontextprotocol.io) servers in **Settings → Integrations** (no auth, bearer token, or OAuth sign-in) and pick which tools Talorys may use. Tools start off, state-changing calls wait for your approval, and MCP is never used by scheduled routines. See [docs/mcp.md](docs/mcp.md).
- **Web search (optional)** — let Talorys look things up in chat with [Tavily](https://tavily.com) or [Exa](https://exa.ai) using your own API key (both offer free monthly allowances), or [You.com](https://you.com) or [Keenable](https://keenable.ai) without a key. Off by default; each query waits for approval by default, only the query is sent, and Talorys never opens pages. See [docs/web-search.md](docs/web-search.md).

### Ownership & Resilience
- **Single-user by design** — no signup, no multi-tenant database, no teams. The installer sets your owner password.
- **Works without AI** — Today, tasks, notes, projects, memories, webhooks, and scheduled reminders keep working if Workers AI is unavailable or your free daily allocation is used up.
- **Localized UI** — built-in English, Polish (`pl`), Korean (`ko`), Simplified Chinese (`zh-CN`), and Traditional Chinese (`zh-TW`).

---

## Screenshots

| Today | Chat with tool activity |
| :---: | :---: |
| ![Today](docs/screenshots/today.png) | ![Chat](docs/screenshots/chat.png) |
| **Tasks** | **Notes (Markdown writer)** |
| ![Tasks](docs/screenshots/tasks.png) | ![Notes](docs/screenshots/notes.png) |
| **Memory (dark mode)** | **Automations** |
| ![Memory](docs/screenshots/memory.png) | ![Automations](docs/screenshots/automations.png) |

<p align="center">
  <img src="docs/screenshots/mobile.png" alt="Mobile dark mode" width="250" />
  &nbsp;&nbsp;&nbsp;
  <img src="docs/screenshots/login.png" alt="Owner unlock screen" width="560" />
</p>

---

## How it works

```text
Browser / PWA ──HTTPS──▶ Cloudflare Pages (React app + /api Pages Function)
                               │  service binding (private — no public URL)
                               ▼
                         Private Worker (Hono router)
                               │  getAgentByName("personal-agent")
                               ▼
                         TalorysAgent — Cloudflare Agents SDK Durable Object
                           ├─ SQLite: conversations, memories, tasks, notes, projects,
                           │          automations, events, sessions, settings, usage, file metadata
                           ├─ Private R2 bucket (optional): file contents and versions
                           ├─ Workers AI: @cf/zai-org/glm-4.7-flash (streaming + tool calling)
                           └─ Alarms: reminders and recurring schedules
```

- The browser only ever talks to your `*.pages.dev` site. `/api/*` requests run a Pages Function that forwards them over a **service binding** to the agent Worker.
- The agent Worker is deployed with `workers_dev: false` and `preview_urls: false` — it has **no public URL**.
- Authentication and authorization happen in the Worker, never the frontend.
- Chat responses stream as Server-Sent Events end-to-end.

More detail: [docs/architecture.md](docs/architecture.md).

### Cloudflare services used

| Service | Used for | Free plan |
| --- | --- | --- |
| **Cloudflare Pages** | Frontend + `/api` Pages Function | Yes |
| **Cloudflare Workers** | Private API Worker | Yes |
| **Durable Objects (SQLite)** | Workspace records, file metadata and scheduling alarms | Yes |
| **Workers AI** | Chat model (`@cf/zai-org/glm-4.7-flash`) | Yes, daily allocation |
| **Cloudflare R2** *(optional)* | Private Files library (Settings or CLI) | Opt-in only; requires R2 subscription, account-wide included allowance & potential overages |

Core Talorys runs on the Cloudflare Workers Free plan with no R2 bucket required. Files is optional and provisioned only after explicit billing acknowledgment (in [Settings with Cloudflare authorization](docs/files.md#connect-storage-from-settings), interactive confirmation, `--files --accept-r2-billing`, or `npx create-talorys@latest enable files`). Existing installations without Files keep upgrading without R2; existing installations with Files preserve their R2 bucket automatically.

---

## Deploy

```bash
npx create-talorys@latest
```

The guided installer:

1. Checks Node.js (`22.12+`) and uses its bundled Wrangler CLI (any global `wrangler`/`cf` is detected but not required).
2. Verifies your Cloudflare login, or **opens Cloudflare's authorization page in your browser**.
3. Lets you choose an account (if you have several) and an agent name.
4. Prompts for an owner password (hidden input, strength-checked), hashes it locally with PBKDF2-SHA256, and stores it only as a Cloudflare secret.
5. Optionally provisions a private R2 bucket (`talorys-<id>-files`) only when you opt in (`--files`) and confirm the R2 billing disclosure (declining or lacking R2 permissions lets installation continue without Files).
6. Generates a 256-bit session secret, a Web Push key pair, and unique resource names (`talorys-<id>-agent`, `talorys-<id>-web`).
7. Deploys the private Worker (creating its SQLite Durable Object), stores secrets, and creates/deploys the Pages project with the service binding.
8. Verifies the live deployment (frontend, auth endpoint, unauthenticated rejection, storage health) **without** running any AI inference.
9. Prints the live `https://….pages.dev` URL reported by Cloudflare.

It writes a `talorys/` directory containing `talorys.json` (installation id, account id, resource names, URL — **no secrets**) and deployable artifacts. Keep it for updates.

> **Interrupted midway?** Re-run the same command in the same directory. It reconciles what already exists: no duplicate resources, no password re-prompt if already configured, and **no data is ever deleted**.

Non-interactive installs: `TALORYS_OWNER_PASSWORD=... npx create-talorys@latest --yes --account-id <id>` (no R2 acknowledgment required without Files; add `--files --accept-r2-billing` to also provision optional R2 Files storage, and set `CLOUDFLARE_API_TOKEN` if not logged in).

<details>
<summary><strong>API token permissions (if not using browser OAuth)</strong></summary>

Browser login uses Wrangler's standard OAuth flow — no Global API Key required. If you prefer an API token, grant:

- `Account › Workers Scripts › Edit`
- `Account › Cloudflare Pages › Edit`
- `Account › Workers AI › Read`
- `Account › Workers R2 Storage › Edit` *(only when enabling optional Files storage)*
- `Account › Account Settings › Read`
- `User › User Details › Read` *(optional; shows your email)*

See [docs/deployment.md](docs/deployment.md) for single-Worker and advanced deployment options.

</details>

---

## Access, Privacy & Cost Guardrails

### Access & sessions
Open the URL printed by the installer and unlock with your owner password. Sign in from any number of devices and manage active sessions under **Settings → Security**.

Forgot your password? From your `talorys/` directory:

```bash
npx create-talorys@latest reset-password
```

This replaces the password secret and signs out every device.

### Where your data lives
Your Cloudflare account stores workspace records and file metadata in a SQLite-backed Durable Object (`personal-agent`). When optional Files storage is enabled, a private R2 bucket holds uploaded files and their versions. Talorys contains no telemetry, analytics, tracking or advertising code. You can [connect Files](docs/files.md#connect-storage-from-settings) with the installer or your own private Cloudflare OAuth client. Browser authorization returns directly to your installation.

Cloudflare processes your data to provide its services — including running Workers AI inference on chat messages and relevant memories included in each prompt. If you connect a remote MCP server, calling an enabled tool sends that call's arguments to that server (see [docs/mcp.md#privacy](docs/mcp.md#privacy)).

- Security model & threat mitigations: [docs/security.md](docs/security.md)
- Personal access tokens for scripts: [docs/remote-access.md](docs/remote-access.md)

### What is free and what may cost money
Core Talorys runs on the **Cloudflare Workers Free plan** with no R2 subscription required. Optional Files storage uses a private Cloudflare R2 Standard bucket and requires a separate R2 subscription only if you opt in.

- R2 storage and operation allowances are shared across your account. Talorys tracks local usage estimates in **Settings → Integrations → Files & Storage**.
- Free plans have account-level quotas (requests, Durable Object usage, and a daily Workers AI Neuron allocation).
- When the daily AI allocation is exhausted, chat shows a clear message and resumes after the daily reset; AI-powered file conversion also depends on this allocation. Existing files remain available.
- If your Cloudflare account is on a paid plan, usage beyond included amounts is billed by Cloudflare under your plan.

Built-in guardrails (adjustable in **Settings → AI**): max output tokens, max context tokens (older history is summarized), max tool calls and reasoning steps per request, max AI requests per day, and max scheduled AI runs per day. Embeddings have their own daily cap; simple reminders and task digests never use AI.

<details>
<summary><strong>How local usage estimates are calculated</strong></summary>

The Usage panel separates **provider-reported tokens** from **fallback token estimates**, showing local estimated Neurons and USD inference value for today and the last 7 days using static published Workers AI rates (pricing date and source linked in-app). They are **not a Cloudflare bill or quota balance**: account-wide usage and free allowances are excluded. Unsupported models remain unpriced (not free), mixed coverage is labelled as a partial subtotal, demo/mock calls record no real AI consumption, and completed model steps remain counted if a later step fails or is cancelled. Use the linked Cloudflare dashboard for authoritative account-level usage and billing.

</details>

---

## Backups, Updates & Troubleshooting

### Back up & restore your data
**Settings → Privacy → Download backup** exports `talorys-backup.json` containing conversations, memories (including history), tasks, notes, projects, settings, automations, and event configuration/history — never sessions, credentials, webhook tokens, or signing secrets.

**Back up uploaded files separately.** The workspace JSON includes file metadata only. To save file contents and versions (including large libraries up to 10,000 files / 20,000 versions), use **Settings → Integrations → Files & Storage → Export Files backup** or run `npx create-talorys@latest backup-files` from your installation directory. Complete Files backups use a bounded multipart manifest format (`talorys-files-manifest.json` + numbered UTF-8 byte-bounded part files) alongside SHA-256 verified binaries, remain backward-compatible with legacy v1 single-file manifests, and report explicit completion status (`0` complete, `1` failed, `2` partial; optional `--allow-partial`). Keep both exports. See [Files backup and restore](docs/files.md#complete-backup--restore).

The import limit is 25 MiB per JSON file. For larger exports, Settings offers numbered parts from one snapshot. If a record changes during export, retry the download after the edits finish. Download **all** parts before leaving the page and import them in numeric order so parent records are available first. Each file commits independently. If an import fails, earlier files remain applied and you can retry the failed file. The raw `/api/export` endpoint still returns a single snapshot. If a single record or the settings cannot fit in one file, Settings warns before offering a raw archive that cannot be imported directly.

**Import** validates each file and merges it in one transaction: importing the same backup twice is safe, locally edited items newer than the backup are preserved, imported event sources/rules arrive disabled, historical events are never replayed, and backup files are treated as untrusted (new automations arrive paused; model, limits, demo mode, auto-memory, memory history, and agent name settings are kept intact).

### Update

From your `talorys/` directory:

```bash
npx create-talorys@latest update
```

Existing installations without Files upgrade normally without requiring R2 (interactive updates default to **Update without Files** and remember your choice; unattended `update --yes` keeps Files off). To add optional R2 storage later, run `npx create-talorys@latest enable files` (or pass `--files --accept-r2-billing` unattended). Existing Files buckets are always preserved. See [Files setup](docs/files.md).

The update redeploys the latest Worker and frontend to the **same** resources — Durable Object storage is never recreated (append-only migrations), your password and sessions stay intact, and schema migrations run transactionally on first request. Also available: `status` and `doctor`.

### Troubleshooting

| Problem | Fix |
| --- | --- |
| Installer stopped midway | Re-run the same command; it resumes cleanly. |
| *"did not pass its health checks yet"* | New `pages.dev` sites can take a few minutes. Re-run. |
| Permission errors | Use an account with Workers and Pages edit access (plus R2 edit access only when enabling optional Files), or a token with the permissions above. |
| Chat says the AI allocation is used up | Wait for the daily reset, or enable **Demo mode** in **Settings → AI**. |
| Locked out after failed logins | Wait 15 minutes, or run `npx create-talorys@latest reset-password`. |

Run `npx create-talorys@latest doctor` to diagnose automatically, or read [docs/troubleshooting.md](docs/troubleshooting.md).

---

## Local Development

Requirements: **Node.js 22.12+**.

```bash
git clone https://github.com/rociiu/talorys.git
cd talorys
npm ci
npm run dev
```

`npm run dev` launches the agent Worker (`wrangler dev`, port `8787`), the Pages Function service-binding proxy (`wrangler pages dev`, port `8788`), and the Vite UI (`http://localhost:5173`) in one terminal. It creates `apps/agent/.dev.vars` with a local password (`talorys-dev-password`, override with `TALORYS_DEV_PASSWORD`) and uses the deterministic mock AI provider — no Cloudflare login needed. State persists in `.wrangler/state`.

Common scripts: `npm run build`, `npm test`, `npm run test:e2e`, `npm run test:pack`, `npm run typecheck`, `npm run lint`. See [docs/development.md](docs/development.md).

### Repository layout

```text
apps/agent              Private Worker: Hono API, TalorysAgent, tools, SQLite repositories
apps/web                React + Vite app, Pages Function (functions/api/[[path]].ts)
packages/shared         Zod schemas, types, recurrence/DST logic, password hashing
packages/create-talorys One-command installer (npm package)
site/                   Static landing page (GitHub Pages)
tests/e2e               Playwright UI tests
tests/smoke             Optional real-account deployment smoke test
docs/                   Architecture, deployment, development, security, troubleshooting
```

---

## Credits

Thanks to everyone who has contributed to Talorys:

- [Roc Yu (@rociiu)](https://github.com/rociiu) — creator and maintainer
- [Derek (@KrunchMuffin)](https://github.com/KrunchMuffin) — Node.js 22 requirement, task deletion and cancelled-turn fixes, Windows build support
- [Rudy Celekli (@rudycelekli)](https://github.com/rudycelekli) — automation lifecycle, deployment verification, and portable backup settings fixes
- [Andrew B (@who)](https://github.com/who) — opt-in semantic recall for memories
- [Mendy Landa (@MendyLanda)](https://github.com/MendyLanda) — single-Worker deployment
- [Michael Tuszynski (@michaeltuszynski)](https://github.com/michaeltuszynski) — untrusted backup import handling, daily AI budget accounting, and approvals bound to what was shown
- [김형준 (@wasuphj)](https://github.com/wasuphj) — password policy, recurrence date, and vector guard fixes

## License

[MIT](LICENSE)
