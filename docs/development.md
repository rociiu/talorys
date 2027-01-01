# Development

Local and generated Workers keep observability enabled with tracing off to limit request data collection and avoid additional trace volume. No trace sampling is configured.

```bash
npm ci
npm run dev
```

| Process | Port | Purpose |
| --- | --- | --- |
| `wrangler dev --local` (apps/agent) | 8787 | Agent Worker + Durable Object (state in `.wrangler/state`) |
| `wrangler pages dev` (apps/web) | 8788 | Real Pages Function + `AGENT` service binding |
| Vite | 5173 | UI with HMR; proxies `/api` to 8788 |

`scripts/dev-setup.mjs` creates `apps/agent/.dev.vars` (git-ignored) with
`TALORYS_ENV=development`, the mock AI provider, a local password hash and a
session secret and a Web Push key pair (browsers allow push on `localhost`). Set `TALORYS_DEV_PASSWORD` before the first run to choose the
password, or delete the file to regenerate. A file made before push existed gets a
Web Push key pair added on the next run; nothing else in it changes.

`apps/agent/wrangler.jsonc` leaves the optional `FILES` R2 binding commented out by default so local dev matches the default Workers Free installation. Uncomment the `r2_buckets` line in `apps/agent/wrangler.jsonc` to test local Wrangler R2 emulation without a Cloudflare account. Run `npm run test:e2e -- files.spec.ts` for the desktop and mobile Files checks.

### Real Workers AI locally

```bash
npx wrangler login
npm run dev:remote-ai -w @talorys/agent   # instead of dev:agent
```

### Scripts

| Script | What it does |
| --- | --- |
| `npm run build` | Web build, Worker bundle (dry run), CLI + templates |
| `npm test` | Offline semantic evaluation, shared, agent (inside workerd), web, Pages Function and installer tests |
| `npm run test:e2e` | Playwright UI tests on an isolated local stack |
| `npm run test:pack` | After `npm run build`, `npm pack` the installer and run it outside the monorepo |
| `npm run test:smoke` | [Real deployment test](deployment.md#real-account-smoke-test) (requires credentials; add `TALORYS_SMOKE_FILES=1` for optional R2 Files checks) |
| `npm run typecheck` | TypeScript across all workspaces |
| `npm run lint` | Biome |

### Mock AI intents

`remember …`, `add task …`, `add note …`, `complete task …`, `list tasks`,
`remind me in N minutes to …`, `search …`. Anything else gets an echo reply.

### Semantic recall

With the mock AI provider (or demo mode), [semantic recall](semantic-recall.md)
uses the mock embedder instead of Workers AI: a deterministic hashed bag of
words plus a small concept table (car/tesla/oil, vegetarian/dinner,
peanut/allergic, city/denver, heights/mountains/knee). It exercises the full
code path offline but does not produce real semantic similarity. The Settings
card shows "Mock (local dev)" as the embedder. Use `dev:remote-ai` to try real
embeddings.

### Adding a tool

1. Create `apps/agent/src/tools/<name>.ts` with `defineTool({...})` entries.
2. Register them in `apps/agent/src/tools/index.ts`.
3. Add tests in `apps/agent/test/`.

### UI text and languages

Talorys ships the web UI in five languages: English (`en`, default and fallback), Korean (`ko`), Polish (`pl`), Simplified Chinese (`zh-CN`), and Traditional Chinese (`zh-TW`). In Settings → General, the owner can pick a language or keep **Browser default** (`"system"`), which matches `navigator.languages` (falling back to English) and keeps `<html lang>` in sync.

UI text lives in `apps/web/src/lib/i18n/en.ts`. Components read it through `useI18n()`: `t("key")` for plain strings and attributes, `rich("key", {...})` when a parameter is an element such as `<code>`. Placeholders are written as `{name}` and their names are type-checked against the English text. A plural message is an object keyed by `Intl.PluralRules` categories (`one`, `few`, `many`, `other`, ...) and takes `{count}`. Missing keys fall back to English and use English grammatical plural rules while still formatting numbers for the active locale.

Keys are grouped by where the text appears: `nav.*` for the app shell, `tasks.*`, `memory.*`, `notes.*`, `chat.*`, `automations.*`, `events.*`, `settings.*` and so on for each page, `errors.*` and `validation.*` for localized error messages, and `common.*` for shared labels such as Cancel, Delete and Close.

Pass `locale` from `useI18n()` to `formatDateTime`, `formatDue`, `relativeTime`, `formatSchedule`, `toLocaleString` and other display formatters. With `"system"` it resolves to the browser's locale, so nothing changes for owners who never pick a language. Schedule formatting in `apps/web/src/lib/i18n/schedule.ts` formats the owner's configured wall-clock times using `Intl.DateTimeFormat` with `timeZone: "UTC"` so presentation never shifts into the browser's timezone.

Structured validation and domain errors are translated through `apps/web/src/lib/i18n/errors.ts`:

- `packages/shared/src/password-policy.ts` exports `evaluatePasswordStrength()` returning a stable `PasswordPolicyCode` alongside the English message (while `checkPasswordStrength()` preserves the string API).
- `packages/shared/src/validation.ts` serializes Zod errors into safe `ValidationIssue` entries (schema constraints and stable `ValidationIssueReason` codes only — never raw user input or credentials). `ValidationError.fromZod()` attaches these to `error.details`, and `AppError` carries optional `reason?: ApiErrorReason` codes alongside existing English messages.
- `translateApiError()` translates known `reason` codes first, then structured `ValidationIssue` entries, falling back cleanly to the server's English message or a localized generic message.

To add or maintain a language:

1. Add its code to `LANGUAGES` in `packages/shared/src/constants.ts`.
2. Create `apps/web/src/lib/i18n/<code>.ts` exporting an object that `satisfies Translation`. Every shipped dictionary is tested in `apps/web/test/i18n.test.ts` for full key parity with `en.ts`, matching placeholders across every plural form, and non-empty strings.
3. Register it in `translations` in `apps/web/src/lib/i18n/core.ts` and add its name, in that language, to `LANGUAGE_NAMES` in `apps/web/src/lib/i18n/index.tsx`.

Intentionally untranslated surfaces:

- User-generated content (notes, tasks, titles, memories, messages), AI-generated replies, and third-party MCP/search tool outputs.
- Server-generated reminder, digest, and Web Push notification bodies, as well as generic or third-party provider error text without an application error code.
- The agent's system prompt and tool descriptions (the model replies in the language the owner writes in), CLI commands, URLs, and internal identifiers.

### Adding a migration

Append to `MIGRATIONS` in `apps/agent/src/db/migrations.ts` with the next
version. Never edit existing entries or drop owner data.

### Agent execution hardening modules

Key execution-hardening modules live in `apps/agent/src/agent/`:

- `tool-journal.ts`: durable per-turn execution receipts (`tal_chat_tool_runs`)
  and turn-level legacy uncertainty markers (`tal_chat_turn_uncertainty`).
- `fallback.ts`: deterministic outcome-aware fallback responses when a completed
  turn returns no text, driven by reconciled approval, task-plan, and receipt states.
- `context-budget.ts`: deterministic context allocation across system prompt,
  bounded retry receipts, tool schemas, reserved tool-result headroom, and recent
  conversation history, paired with `memory.ts`'s resumable summary cursor
  (`summary_upto`, `summary_upto_id`, `summary_upto_offset`).

Deterministic regression tests for these modules and OAuth authorization binding
live in `apps/agent/test/agent-hardening.test.ts`,
`apps/agent/test/agent-hardening-followup.test.ts`,
`apps/agent/test/agent-hardening-blockers.test.ts`,
`apps/agent/test/mcp-oauth.test.ts`, and
`apps/agent/test/mcp-oauth-concurrency.test.ts`.

### Live agent model evaluation

The normal agent tests use mocked inference. To exercise tool selection, memory recall,
indirect prompt injection and destructive approvals against the configured Workers AI model,
run the opt-in evaluation with Wrangler authenticated to a Cloudflare account:

```bash
TALORYS_LIVE_AI_EVAL=1 npm run test -w @talorys/agent -- test/agent-live-eval.test.ts
```

The evaluation uses disposable local Durable Object storage and synthetic tasks, notes and memories.
The inference calls use the account's Workers AI allocation. Results can vary between model releases.
