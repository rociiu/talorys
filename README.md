# Talorys

**Your personal AI agent. Your own cloud.**

Website: [rociiu.github.io/talorys](https://rociiu.github.io/talorys/)

Talorys is a free, open-source personal AI assistant that runs entirely inside
**your own Cloudflare account**. It chats with you, remembers what matters,
manages tasks, notes and projects, and runs reminders and routines on a
schedule — without any server, database or account operated by the Talorys
developers.

One person. One Cloudflare account. One command. One personal AI agent.

```bash
npx create-talorys@latest
```

Or install it with [Appflare](https://appflare.dev), which deploys it as a
[single Worker](docs/deployment.md#one-worker-without-pages):

[![Install with Appflare](https://appflare.dev/badge.svg)](https://appflare.dev/install/talorys/)

---

## 1. What Talorys is

- **Today** — a personal daily overview with your focus tasks, overdue and upcoming work, project activity, reminders and deterministic next-step suggestions. It is the first page you see, uses no AI, and links directly to the relevant task, project, automation or chat plan.
- **A private assistant** — chat with streaming responses, Markdown and tool activity indicators.
- **Memory** — durable personal facts and preferences you can view, edit and delete. Only the most relevant memories are sent to the model on each turn.
- **Semantic recall (optional)** — finds memories by meaning as well as keyword, lists them newest first with their saved date, and lets the agent find tasks, notes and automations by meaning. Off by default; turn it on with the **Semantic memory recall** switch near the bottom of Settings → AI (its other settings appear once it is on), or install with `--semantic`. See [docs/semantic-recall.md](docs/semantic-recall.md).
- **Memory history** — facts that change over time: when you say you sold your car, Talorys asks you whether the old one is now a past fact, and with the optional AI check a confident answer does it for you. Unclear conflicts also wait for your review. See [docs/memory-history.md](docs/memory-history.md).
- **Tasks, notes and projects** — full CRUD in the UI, and from chat ("Add a task to review my project tomorrow"). Project pages bring related work together with actionable task counts instead of estimated percentages. Chat task due dates reject impossible calendar dates, including timestamps with explicit UTC offsets.
- **AI task planning** — describe a goal ("Plan the tasks to launch my iOS app next month") and Talorys proposes a plan as an interactive card in chat. Review, edit or remove tasks, pick a project, then confirm: nothing is created until you do, and confirming creates everything at once, exactly once.
- **Automations** — one-time and recurring reminders, daily task digests and optional AI routines, delivered to an in-app notification center. They run on Durable Object alarms, so nothing has to stay online.
- **Event ingestion (webhooks)** — receive authenticated webhooks from GitHub, Home Assistant, iOS Shortcuts, or custom apps inside your own Cloudflare account. Deterministic Trigger → Conditions → Actions rules create tasks, notes, notifications, activity entries, or reviewable memory proposals without requiring AI; optional AI classification is off by default and strictly budgeted. See [docs/event-ingestion.md](docs/event-ingestion.md).
- **Push notifications** — reminders, digests and routines also arrive as system notifications on the phones and computers you turn them on for, even when Talorys is closed (Settings → General). Uses standard Web Push, encrypted end to end; on iPhone and iPad, add Talorys to the Home Screen first.
- **Chat alerts** — a system notification when a reply finishes or needs your approval while you're in another window (Settings → General, per device). Talorys must stay open, since closing it stops the reply.
- **Remote MCP servers (optional)** — connect remote [MCP](https://modelcontextprotocol.io) servers in Settings → Integrations (no auth, a bearer token, or OAuth sign-in) and choose which of their tools Talorys may use. Tools start off, and calls that may change something wait for your approval. Not used by scheduled routines. See [docs/mcp.md](docs/mcp.md).
- **Web search (optional)** — let Talorys look things up on the web in chat with [Tavily](https://tavily.com) or [Exa](https://exa.ai) using your own API key (both have free monthly allowances), or [You.com](https://you.com), which works without a key. Off by default; by default each query waits for your approval. Only the query is sent, and Talorys never opens pages. See [docs/web-search.md](docs/web-search.md).
- **Single-user by design** — no signup, no accounts, no teams. The installer sets the owner password.
- **Works without AI** — Today, tasks, notes, memories and reminders keep working if Workers AI is unavailable or your free quota is used up.

### Screenshots

| Today | Chat with tool activity |
| --- | --- |
| ![Today](docs/screenshots/today.png) | ![Chat](docs/screenshots/chat.png) |
| **Tasks** | **Memory (dark mode)** |
| ![Tasks](docs/screenshots/tasks.png) | ![Memory](docs/screenshots/memory.png) |
| **Automations** | |
| ![Automations](docs/screenshots/automations.png) | |

<p align="center"><img src="docs/screenshots/mobile.png" alt="Mobile" width="260"> &nbsp; <img src="docs/screenshots/login.png" alt="Login" width="520"></p>

## 2. How it works

```
Browser ──HTTPS──▶ Cloudflare Pages (React app + /api Pages Function)
                         │  service binding (no public URL)
                         ▼
                   Private Worker (Hono router)
                         │  getAgentByName("personal-agent")
                         ▼
                   TalorysAgent — Cloudflare Agents SDK Durable Object
                     ├─ SQLite: conversations, memories, tasks, notes, projects,
                     │          automations, sessions, settings, usage
                     ├─ Workers AI: @cf/zai-org/glm-4.7-flash (streaming + tool calling)
                     └─ Alarms: reminders and recurring schedules
```

- The browser only ever talks to your `*.pages.dev` site. `/api/*` requests run a
  Pages Function that forwards them over a **service binding** to the agent Worker.
- The agent Worker is deployed with `workers_dev: false` and `preview_urls: false`:
  it has **no public URL**.
- Authentication and authorization happen in the Worker, not the frontend.
- Chat responses stream as Server-Sent Events end-to-end.

More detail: [docs/architecture.md](docs/architecture.md).

## 3. Cloudflare services used

| Service | Used for | Free plan |
| --- | --- | --- |
| Cloudflare Pages | Frontend + Pages Function | Yes |
| Cloudflare Workers | Private API Worker | Yes |
| Durable Objects (SQLite) | All data, scheduling alarms | Yes |
| Workers AI | Chat model (`@cf/zai-org/glm-4.7-flash`) | Yes, daily allocation |

Talorys does **not** provision R2, D1, KV, Vectorize, AI Search, Workflows or any
paid service.

## 4. Deploy

```bash
npx create-talorys@latest
```

The installer:

1. Checks Node.js (22.12+) and uses its bundled Wrangler CLI (any globally installed `wrangler`/`cf` is detected but not required).
2. Verifies your Cloudflare login, or **opens Cloudflare's authorization page in your browser**.
3. Lets you choose an account (if you have several) and an agent name.
4. Asks for an owner password (hidden input, strength-checked). It is hashed locally with PBKDF2-SHA256 and stored only as a Cloudflare secret.
5. Generates a 256-bit session secret, a Web Push key pair, and unique resource names (`talorys-<id>-agent`, `talorys-<id>-web`).
6. Deploys the private Worker (creating its SQLite Durable Object), stores secrets, creates and deploys the Pages project with the service binding.
7. Verifies the live deployment (frontend, auth endpoint, unauthenticated rejection, storage health) **without** running any AI inference.
8. Prints the real `https://….pages.dev` URL reported by Cloudflare.

It writes a `talorys/` directory containing `talorys.json` (installation id,
account id, resource names, URL — **no secrets**) and the deployable artifacts.
Keep it for updates.

**Interrupted?** Run the same command again in the same place. It reconciles
what already exists: no duplicate resources, no password re-prompt if the
password is already configured, and **no data is ever deleted**.

Non-interactive installs: `TALORYS_OWNER_PASSWORD=... npx create-talorys@latest --yes --account-id <id>`
(with `CLOUDFLARE_API_TOKEN` set if you are not logged in).

### Permissions

Browser login uses Wrangler's standard OAuth flow — no Global API Key. If you
use an API token instead, it needs:

- Account › Workers Scripts › Edit
- Account › Cloudflare Pages › Edit
- Account › Workers AI › Read
- Account › Account Settings › Read
- User › User Details › Read (optional; shows your email)

See [docs/deployment.md](docs/deployment.md).

## 5. Access

Open the URL the installer prints and enter your owner password. Today shows what needs attention; use Chat whenever you want help or want to describe a plan.
Sign in from any number of devices — they are all the same owner. Manage
sessions under **Settings → Security**.

Forgot the password? From your `talorys/` directory:

```bash
npx create-talorys@latest reset-password
```

This replaces the password secret and signs out every device.

## 6. Where your data lives

All data is stored in a single SQLite-backed Durable Object (`personal-agent`)
**in your Cloudflare account**. Talorys has no telemetry, analytics, tracking or
advertising code and sends nothing to its developers.

Cloudflare processes your data to provide its services — including running
Workers AI inference on your chat messages and the relevant memories included
in each prompt. Review Cloudflare's privacy policy and Workers AI terms.

If you connect a remote MCP server, calling one of its tools sends that call's
arguments to the server, outside your Cloudflare account. Nothing is sent to an
MCP server unless you connected it and turned the tool on. See
[docs/mcp.md](docs/mcp.md#privacy).

Security model and threat mitigations: [docs/security.md](docs/security.md).

Calling the API from scripts with personal access tokens: [docs/remote-access.md](docs/remote-access.md).

## 7. What is free and what may cost money

Talorys is designed to fit the **Cloudflare Workers Free plan** and never enables
paid features on its own. It is not "unlimited free", though:

- Free plans have account-level quotas (requests, Durable Object usage, a daily
  Workers AI Neuron allocation). Quotas are set by Cloudflare and can change.
- When the AI allocation is exhausted, chat shows a clear message and resumes
  after the daily reset. Everything else keeps working, and your data is untouched.
- If your account is on a paid plan, usage beyond included amounts is billed by
  Cloudflare under your plan.

Built-in guardrails (adjustable in **Settings → AI**): max output tokens, max
context tokens (older history is summarized), max tool calls and reasoning
steps per request, max AI requests per day (every chat-model call counts, including
each reasoning step, history summary and memory check), and max scheduled AI runs
per day. Embeddings have their own daily request cap. Simple reminders and task
digests never use AI.

The Usage panel separates **provider-reported tokens** from **fallback token
estimates**, and shows local estimated Neurons and USD inference value for today
and the last seven days. Model-specific estimates use static published Workers AI
rates at the time each call is recorded; the pricing date and source are linked
in the panel. They are **not a Cloudflare bill or quota balance**: account-wide
usage and free allowances are excluded. No account credentials or extra network
calls are needed for these estimates.

Unsupported models remain unpriced, not free. Mixed coverage is labelled as a
partial subtotal, while historical mixed token counts retain an unknown model
and provenance and cannot be repriced. Demo/mock calls show estimated tokens but
have no real AI consumption and no Neuron or USD estimate. Completed model steps
remain counted if a later step fails or is cancelled; steps without a usage
receipt cannot be measured. Use the linked Cloudflare dashboard for account-level
usage and billing.

## 8. Local development

Requirements: Node.js 22.12+.

```bash
git clone https://github.com/rociiu/talorys.git
cd talorys
npm install
npm run dev
```

`npm run dev` starts the agent Worker (`wrangler dev`, port 8787), the Pages
Function proxy with its service binding (`wrangler pages dev`, port 8788) and
the Vite UI (http://localhost:5173) in one terminal. It creates
`apps/agent/.dev.vars` with a local password (`talorys-dev-password`, override
with `TALORYS_DEV_PASSWORD`) and uses the deterministic mock AI provider, so no
Cloudflare login is needed. State persists in `.wrangler/state`.

Other scripts: `npm run build`, `npm test`, `npm run test:e2e`, `npm run test:pack`,
`npm run typecheck`, `npm run lint`. See [docs/development.md](docs/development.md).

## 9. Back up your data

- **Settings → Privacy → Download backup** produces `talorys-backup.json` with
  conversations, memories, tasks, notes, projects, settings, automations and
  event configuration/history (never sessions, credentials, webhook tokens or
  signing secrets). Imported event sources and rules arrive disabled, and
  imported historical events are never replayed. **Import** validates the file and merges it in
one transaction; importing the same backup twice is harmless, and a memory,
task, note or project you edited locally after the backup was made is not
overwritten. Memory history (current vs. past facts) is included. Older backups import as before. Settings include
the effective installer defaults. If an imported timezone changes, retained
local automations are also rescheduled in that timezone. A backup file is
treated as untrusted: new automations arrive paused, existing automations are
never changed except to pause them, and the model, limits, demo mode,
auto-memory, memory history and agent name settings are kept as they are (the
import result lists any it skipped).

## 10. Update

From your `talorys/` directory:

```bash
npx create-talorys@latest update
```

This redeploys the latest Worker and frontend to the **same** resources. The
Durable Object namespace is never recreated (migrations are append-only), the
owner password and sessions are kept, and schema migrations run automatically
and transactionally on first request. Also available: `status` and `doctor`.

## 11. Troubleshooting

| Problem | Fix |
| --- | --- |
| Installer stopped midway | Re-run the same command; it resumes. |
| "did not pass its health checks yet" | New `pages.dev` sites can take a few minutes. Re-run. |
| Permission errors | Use an account where you can edit Workers and Pages, or a token with the permissions above. |
| Chat says the AI allocation is used up | Wait for the daily reset; or enable Demo mode in Settings → AI. |
| Locked out after failed logins | Wait 15 minutes, or reset the password with the CLI. |

`npx create-talorys@latest doctor` checks everything automatically. More in
[docs/troubleshooting.md](docs/troubleshooting.md).

## Repository layout

```
apps/agent              Private Worker: Hono API, TalorysAgent, tools, SQLite repositories
apps/web                React + Vite app, Pages Function (functions/api/[[path]].ts)
packages/shared         Zod schemas, types, recurrence/DST logic, password hashing
packages/create-talorys The one-command installer (npm package)
tests/e2e               Playwright UI tests
tests/smoke             Optional real-account deployment test
docs/                   Architecture, deployment, development, security, troubleshooting
```

## Credits

Thanks to everyone who has contributed to Talorys:

- [Roc Yu (@rociiu)](https://github.com/rociiu) — creator and maintainer
- [Derek (@KrunchMuffin)](https://github.com/KrunchMuffin) — Node.js 22 requirement, task deletion and
  cancelled-turn fixes, Windows build support
- [Rudy Celekli (@rudycelekli)](https://github.com/rudycelekli) — automation lifecycle, deployment
  verification, and portable backup settings fixes
- [Andrew B (@who)](https://github.com/who) — opt-in semantic recall for memories
- [Mendy Landa (@MendyLanda)](https://github.com/MendyLanda) — single-Worker deployment
- [Michael Tuszynski (@michaeltuszynski)](https://github.com/michaeltuszynski) — untrusted backup import
  handling, daily AI budget accounting, and approvals bound to what was shown
- [김형준 (@wasuphj)](https://github.com/wasuphj) — password policy, recurrence date, and vector
  guard fixes

## License

[MIT](LICENSE)
