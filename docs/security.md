# Security

Talorys is single-user. The threat model assumes the internet can reach your
`pages.dev` URL; only the owner should be able to read or change data.

## Authentication

- The owner password is hashed **on the installer's machine** with
  PBKDF2-HMAC-SHA256 (100,000 iterations — the Workers maximum — 16-byte random
  salt) and stored as the `OWNER_PASSWORD_HASH` Worker secret. The plaintext
  never leaves the machine, is never written to disk and is never logged.
  The exception is a [one-Worker deploy](deployment.md#one-worker-without-pages)
  using `OWNER_PASSWORD`: the plaintext is then stored as an (encrypted) Worker
  secret. It must pass the installer's strength check, or the Worker treats
  the password as not configured and refuses every login.
- A 256-bit `SESSION_SECRET` is generated locally and stored as a Worker secret.
- Sessions are random 256-bit tokens in an `HttpOnly; Secure; SameSite=Strict;
  Path=/` cookie named `__Host-talorys_session`. The database stores only
  `HMAC(SESSION_SECRET, token)`; a storage leak cannot be replayed.
- Sessions expire after 30 days, or 14 days of inactivity. Logout and
  "sign out other sessions" revoke server-side. At most 20 sessions are kept.
- Changing the password in the UI signs out other devices.
- `reset-password` (CLI) replaces the secret; the Durable Object detects the
  changed fingerprint, discards any UI-set password and revokes every session.
- There is no signup, setup or ownership-claim endpoint.

## Brute force

5 failed logins per client within 15 minutes lock that client. A client is the
IP address from `CF-Connecting-IP`, or its whole /64 for IPv6, since one
subscriber usually holds a /64 and could otherwise rotate addresses. 25 failures
overall lock login globally for the window, except for networks that signed in
successfully within the last 30 days, so a distributed attack cannot lock the
owner out of their usual networks (their per-client limit still applies).
Responses include `Retry-After`. Password changes are subject to the same limiter.

## CSRF

Every non-GET request must carry `x-talorys-request: 1` (cross-site forms cannot
set custom headers, and no CORS is ever granted), an `Origin` equal to the
request origin (or a same-origin `Sec-Fetch-Site`), and the cookie is
`SameSite=Strict`.

## Backend exposure

The Worker is deployed with `workers_dev: false` and `preview_urls: false`. It is
reachable only through the Pages service binding. A one-Worker deploy is public
on `workers.dev` instead, behind the same checks. Authorization is enforced in
the Worker for every route except `GET /api/health`, `POST /api/auth/login` and
`GET /api/auth/session`. Without a session or access token, `GET /api/health`
leaves out the exact version and schema. The agent instance name is fixed server-side.

## XSS and browser hardening

- React escapes output; Markdown is rendered without raw HTML; remote images in
  model output are not loaded; links open with `noopener noreferrer`.
- `_headers` sets a strict CSP (`script-src 'self'`, `connect-src 'self'`,
  `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `nosniff`, HSTS and a
  restrictive `Permissions-Policy`.
- The service worker (`/sw.js`) only shows push notifications and caches
  nothing; a notification click can only open a path on the app's own origin.
- No secrets or bindings exist in browser code (the build checks for this).

## Prompt injection and tool safety

- The system prompt marks notes, memories, tool results and history as data.
- Destructive tools (`delete_task`, `delete_note`, `forget_memory`,
  `cancel_automation`, `replace_note_content`) never run during the agent's turn.
  They only create a proposal; the owner approves or declines it with a button
  (an authenticated, CSRF-protected request), and each proposal runs at most once.
  Approval claims are recorded before execution and become successful only after
  the action completes. The local target check and mutation are synchronous, and
  synchronous local SQLite writes commit with their approval status. An interrupted external
  approval has an uncertain outcome and requires checking the service before a
  new attempt. A proposed note rewrite shows the new text in full on its card.
- A proposal is bound to the item as it was shown: if the item changes before the
  owner approves (an edit, another tab, a backup import), approval fails and
  nothing is done. External calls recheck the current reviewed schema, destination,
  authorization identity (`auth_generation`), and approval policy immediately
  before dispatch, including after session acquisition and before retrying a stale
  session.
- Task plans (`propose_task_plan`) only store a draft. Tasks are created by the
  owner's authenticated confirm request, which is bound to the draft's
  conversation and revision, re-validates the final plan on the server, and
  runs in one transaction at most once. Expired, cancelled and outdated drafts
  are refused. Plan routes are not reachable with remote access tokens.
- The agent cannot erase text on its own: `update_note` only renames a note or
  appends to it, and `update_memory` saves the new wording as a new memory while
  the old one is kept as a past fact.
- Scheduled AI runs get read-only tools plus `notify_owner`.
- Chat retries reuse durable results of completed mutations and never repeat an
  uncertain write automatically. Legacy interrupted replies without execution
  receipts record a durable turn-level uncertainty marker atomically before
  replacing the reply, preventing duplicate mutations across retries and restarts
  until the owner sends a fresh message. External services that do not offer
  idempotency keys cannot provide strict exactly-once execution; ambiguous
  failures are surfaced as uncertain rather than retried automatically. Imported
  messages carry their provenance as historical data when supplied to the model
  and across resumable summarization chunks.
- Per-request limits: tool calls, per-tool caps, duplicate-call detection,
  reasoning steps, output and context tokens; daily caps on AI requests and
  scheduled AI runs. Every model call (each tool-loop step and each history
  summary) is counted against the daily cap before it is made, and the SDK's
  automatic retries are off so no call goes uncounted. A scheduled AI run and an
  embedding request are also counted before the call, so concurrent requests
  cannot overrun their caps.
- No shell, code execution, credentials or deployment tools exist. The only
  built-in tool that makes outbound HTTP requests is `web_search`, off by
  default and described under Web search below. Web Push sends are made by the
  notification service, never by a tool. The only other tools that reach the
  network are remote MCP tools the owner connected and turned on (below).

## Push notifications

- The VAPID private key is a Worker secret, generated locally by the installer
  and sent to Wrangler via stdin. Only the public key reaches the browser.
- Subscription endpoints come from the browser, so they are treated as
  untrusted URLs the Worker will POST to. Only the browser push services are
  accepted (`fcm.googleapis.com`, `updates.push.services.mozilla.com`,
  `*.push.apple.com`, `*.notify.windows.com`; the list is in
  `apps/agent/src/push/endpoint.ts`), over `https` on the default port with no
  credentials in the URL. Redirects are not followed, each send has a 10-second
  timeout, and there are at most 10 devices.
- Payloads are encrypted for each device (RFC 8291, `aes128gcm`). The push
  service (Google, Mozilla, Apple or Microsoft) sees the endpoint, the time and
  the ciphertext size, not the text. The payload is the notification title and
  the first 240 characters of its body, which the device's lock screen may show.
- Subscriptions are device-specific secrets: they are never included in
  backups. Endpoints the push service reports as gone (404/410) are deleted at
  once, and one that fails 10 times in a row is dropped.
- Sending runs in the background and never fails the automation, reminder or
  chat turn that created the notification.
- The routes (`/api/push/*`) need a session and the CSRF checks like every other
  owner route.

## Backups

A backup file is untrusted input; importing one cannot change what Talorys
does on its own:

- New automations arrive paused, and existing ones are never rewritten or
  re-enabled (a backup may only pause them).
- The model, limits, demo mode, auto-memory, memory history and agent name
  settings are not imported. The agent name goes into the system prompt as
  instructions, not marked as data.
- Conversation summaries are dropped; they feed the system prompt but are
  invisible in the UI. They are regenerated from the visible messages.
- Imported messages are marked as imported. Retry refuses them, and recorded
  approvals are stripped, so they never count as the owner's input.
- Malformed tool activity is dropped instead of breaking the chat view.
- MCP servers arrive turned off, with no credential and no enabled tools; an
  existing server is never changed, and unsafe URLs are skipped.

## Installer

- Commands are spawned with argument arrays (no shell).
- Secrets go to Wrangler via stdin only.
- `talorys.json` is checked to contain no secret-like values before writing.
- Error output is sanitized of token-like strings.

## Update check

Once a day, when Settings → About is opened, the Worker fetches
`https://registry.npmjs.org/create-talorys/latest` to see if a newer version
exists. The request carries no user data; npm only sees the Worker's IP. The
browser never contacts npm (`connect-src 'self'` is unchanged). Turn it off
under Settings → About → Check for updates.

## Remote access

Optional machine-client access with named personal access tokens (`tal_…`).

- Tokens are stored as **HMAC(SESSION_SECRET, token)** only; plaintext is returned **once** at creation and cannot be recovered from the database.
- Scopes: `read` (GET allowlist) or `write` (owner-level replace + delete on the allowlist). Max **20** tokens.
- **Revoke** / **Revoke all** destroy hashes immediately. Turning Remote access **off** suspends tokens (Bearer 401) without deleting them; turning it back on restores them.
- CORS stays closed. Server-side clients only.
- Token rows are excluded from backups; a restore never enables Remote access or resurrects tokens.
- **Auth ordering:** a present `Authorization` header must validate as Bearer. Only a **validated** token skips CSRF/session checks. Invalid Bearer never falls back to a cookie.
- Failed-Bearer throttling is keyed by client IP (`CF-Connecting-IP`; IPv6 by /64) and is separate from browser login lockout. Soft per-token rate limits (in-memory; reset on Durable Object restart) return **429** with `Retry-After`.
- Mutations are attributed in the activity log by token name/id prefix (no bodies or credentials), coalesced to at most one `remote.request` row per token per 15-minute window; write volume is also counted per token per day. Memories created via Bearer use source `remote`.
- Bearer cannot create or change `agent_prompt` automations (403); see [Remote access](remote-access.md).

## Web search

Optional and off by default. Full details: [Web search](web-search.md).

- Turned on only from an owner session in Settings → Integrations, and only for
  a provider whose key is set (`TAVILY_API_KEY` or `EXA_API_KEY`, Worker
  secrets that never reach the browser, logs or backups), or You.com, which
  also works without a key (`YDC_API_KEY` is optional). Access tokens can't
  reach the setting, and a backup import never changes it.
- The `web_search` tool sends only the query, plus fixed options, to one fixed
  endpoint per provider (`api.tavily.com/search`, `api.exa.ai/search`,
  `ydc-index.io/v1/search`, or `api.you.com/mcp/free` for You.com without a key), with
  redirects refused, a 10-second timeout and a 512 KiB response cap. It never
  fetches a page or a URL the model chose.
- A query can carry private data out, for example after prompt injection. By
  default each query waits on an approval card, through the same pending-action
  flow as deletions, bound to the provider that was active. The owner can
  choose to search without asking; the prompt and tool description still tell
  the model to keep personal details out of queries.
- Results are clipped (5 results, 200-character titles, 500-character excerpts),
  only http(s) links are kept, and the model is told they are third-party data.
- Chat only: scheduled runs never get the tool. At most 2 searches per turn,
  within the usual tool budget. The activity log records the provider and
  outcome, never the query.

## Remote MCP servers

Optional. Full details: [Remote MCP servers](mcp.md#security-model).

- Managed only from an owner session (`/api/mcp`, CSRF-protected). Access tokens
  are refused, and no tool can add servers or turn tools on.
- Discovered tools start off. An enabled tool either asks for approval on every
  call (the default, through the same pending-action flow as deletions, bound to
  the exact arguments and the tool's permission state) or, if the owner chooses,
  runs without asking. Server annotations such as `readOnlyHint` are shown but
  never trusted.
- MCP tools are never offered to scheduled runs: the runner doesn't load them,
  and the executor drops external tools outside chat.
- Bearer tokens and OAuth sign-ins (tokens, client registration, PKCE verifier)
  are AES-256-GCM encrypted under `MCP_CREDENTIAL_KEY`, bound to the server id,
  sent only to the configured origin, and never returned, logged, sent to the
  model or exported.
- OAuth uses the authorization code flow with PKCE as a public client. The
  state is random, server-bound, single use (consumed atomically via SQLite
  compare-and-swap on the encrypted credential and `auth_generation`), and
  expires in 10 minutes; the callback is finished by an app page that posts it
  with the owner's session and CSRF header. Authorization servers must pass the
  same endpoint checks as MCP servers, and the access token is never sent to
  them. Each server carries a non-secret `auth_generation` counter that
  increments atomically on new OAuth grants, reauthorization, credential
  invalidation/clearing/replacement, or auth configuration changes while staying
  stable across ordinary access-token refreshes and refresh-token rotations.
  Every OAuth provider instance is bound to its `auth_generation` (and callback
  attempt id) and writes credentials only via SQLite compare-and-swap
  (`WHERE id = ? AND auth_type = 'oauth' AND auth_generation = ? AND credential IS ?`),
  preventing stale providers, superseded callbacks, or concurrent writes from
  overwriting newer credentials or lost updates. Cached MCP sessions are fenced
  by generation so stale session establishment or cleanup cannot replace or
  close a newer valid session; approvals and captured MCP tool permissions bind
  to `auth_generation` so an approval from one OAuth account can never execute
  under another.
- Endpoints must be public `https://` hosts. Private, loopback, link-local,
  metadata and reserved addresses are refused, both as literals and as DNS
  answers (checked over DNS-over-HTTPS before each new connection). Redirects
  are refused, and every request must stay on the configured origin.
- Calls share the turn's tool budget, per-tool caps and duplicate detection, and
  are bounded by timeouts and response-size limits. Results and descriptions are
  marked as untrusted third-party data in the prompt.
- A changed tool definition hides the tool until the owner reviews it again.
- Backups carry only server names, URLs and auth types; imported servers arrive
  turned off, without credentials or tools.

## Event ingestion

Optional external webhook ingestion. Full details: [Event Ingestion Pipeline](event-ingestion.md).

- **Strict isolation**: `POST /api/events/ingest/:sourceId` uses its own
  source-scoped authentication (`tev_` Bearer HMAC digest or GitHub
  `X-Hub-Signature-256` raw-body HMAC-SHA256) and never grants access to owner
  routes, tasks, notes, memories, settings, or `/api/events/*` management APIs.
  Personal access tokens (`tal_`) cannot call webhook ingestion or event admin routes.
- **Non-enumeration & bounded auth throttling**: invalid, missing, or unknown-source
  credentials return identical `401` responses; failed attempts are IP-throttled in a
  hard-bounded in-memory map (max 256 tracked clients + overflow protection that never
  evicts active throttled clients) with coalesced activity logs and buffered daily
  counter updates so auth floods cannot exhaust DO memory or grow SQLite.
- **Signing-secret encryption & credential revisions**: GitHub webhook secrets are
  AES-256-GCM encrypted under `EVENT_CREDENTIAL_KEY` bound to `sourceId` as associated
  data. Generic bearer tokens are stored only as source-bound
  `HMAC-SHA256(SESSION_SECRET, …)` digests and shown once at creation or rotation.
  Every ingestion commit re-checks the authoritative source's enabled state,
  `credential_revision`, and `allowed_event_types` inside the SQLite transaction so
  mid-flight credential rotation or source disablement takes effect atomically.
- **Untrusted payloads**: streaming byte limits are enforced before parsing; depth,
  property count, array length, string length, and timestamp validity are checked;
  prototype-pollution keys are stripped; known sensitive field names are redacted;
  template rendering never evaluates expressions or code; and XSS strings are
  rendered as escaped text.
- **Authorization, revocation & AI boundaries**: `credential_revision` governs
  webhook authentication independently from `authorization_revision` (incremented on
  enable/disable, `allowed_event_types`, or AI-permission changes). Both
  `source_auth_revision` and `rule_version` are enforced right before every automated
  action, retry, recovery, and owner approval, and across in-flight AI classification.
  Disabling or deleting a source, or disabling, modifying, or deleting a rule
  immediately cancels unfinished, failed/retryable, and awaiting-approval runs;
  authorization cancellation is terminal and cannot be bypassed by manual retry or
  re-enabling the source/rule. `propose_memory` and optional AI suggestions require
  explicit owner approval, commit atomically inside SQLite, and expire after 7 days
  (reconciled lazily on read and enforced authoritatively on approval); prompt
  injections in event content remain inert.
- **Backups**: credentials, hashes, encrypted secrets, and active leases are never
  exported; imported sources and rules arrive disabled; imported historical events
  are marked `is_imported = 1` (isolated from live deduplication via a partial unique
  index) and cannot be replayed; imported action runs may only attach to imported
  events (`is_imported = 1`) and use namespaced `import:` idempotency keys.

## Files (optional R2 storage)

Optional private file storage backed by Cloudflare R2 Standard (never provisioned without explicit owner opt-in and billing acknowledgment). Full details: [Files](files.md).

- **Optional [Cloudflare authorization](files-cloudflare-oauth.md)** — Shared setup sends the installation origin to the release maintainer’s static site when the owner chooses Authorize. Its script handles a temporary authorization code in the browser. The relay relies on same-tab state, an origin supplied by the browser, an exact trusted list or explicit owner confirmation for installer-generated Pages addresses, and a fixed return path. The installation checks the session and one-time state before exchanging the code with PKCE. The requested Worker and R2 write permissions apply across the selected account. Owners must trust both the deployment and the relay. Private client setup bypasses the relay.
- **Owner session only**: every `/api/files/*`, `/api/folders/*`, and `/api/{tasks,projects,notes}/:id/files*` route requires a valid owner cookie session plus CSRF (`x-talorys-request: 1`) and `Origin` checks. Personal access tokens (`tal_`) and external webhook sources are explicitly refused (`403`), including `POST /api/tasks` with `file_ids` and `POST /api/chat` with `attachments`. `GET /api/files/backup/manifest` is strictly read-only; creating export pins or multipart export/import sessions requires CSRF-protected `POST`/`PUT`/`DELETE` routes.
- **Private bucket & prefix isolation**: the optional `FILES` binding lives only on the private agent Worker (never Pages), with no public bucket access or presigned URLs. All keys are server-generated UUID paths under `talorys/<installation_id>/` and validated before every storage call; reconciliation never deletes keys outside that prefix and never blindly adopts unknown objects.
- **MIME sniffing & safe delivery**: magic bytes over the first 4 KiB determine the detected type (zero-byte files are rejected as unsupported; Talorys does not claim malware scanning). Executable, macro, archive, and active markup types (HTML, SVG, JS, `.docm`/`.xlsm`, `.zip`, etc.) are never rendered inline and are always served as `application/octet-stream` with `Content-Disposition: attachment` (RFC 5987 sanitized), `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Zero persistent browser binary storage**: file binaries are never stored in `localStorage`, `IndexedDB`, or `/sw.js`; temporary `blob:` URLs are revoked on close/unmount/sign-out.
- **Durable conversation-level document privacy (`doc_protected`)**: once a conversation attaches files, scopes project files, or queries file metadata via file tools, `doc_protected = 1` is persisted transactionally and survives follow-up turns without attachments, conversation summarization, retries, Durable Object restarts, trashing/purging original documents, and backup restore. Protected conversations strip outbound tools (`web_search`, `mcp_*`), memory-write tools (`remember`, `update_memory`), and `autoMemory` before constructing the provider tool list and enforce the block at execution time (including mid-turn metadata tool escalation and blocking pending external tool approvals). External disclosure from protected conversations is unsupported in this release and no silent toggle removes protection. Excerpts are framed as untrusted data; citations are validated against a turn-scoped `TurnSourceRegistry` covering initial and mid-turn tool excerpts; retries cannot expand document scope and stay pinned to original immutable versions; read-only file tools are chat-only (never scheduled), respect the Files-disabled capability matrix, and never expose R2 object keys.
- **Backups, multipart integrity, durable restore & purge safety**: standard workspace JSON exports contain metadata only (never binary bytes or R2 keys) and untrusted imports ignore `settings.files` overrides while monotonically preserving `doc_protected`. Complete file backups (both v2 bounded multipart and legacy v1 single-manifest) are validated as untrusted input: v2 verifies raw part byte lengths, per-part `sha256` and `records_sha256`, index `manifest_sha256`, and cross-part relationships inside isolated staging tables before committing (never mutating live library data on incomplete or invalid sessions); catalog-epoch triggers invalidate exports if the library mutates mid-snapshot. Upload and binary restore streams pre-validate request bodies before claiming attempts, settle synchronously on stream initialization failures without leaking reservations, verify exact byte length and SHA-256 checksums (`FILES_CHECKSUM_MISMATCH`), generate fresh installation-scoped keys, and report conflicts, skipped links, and unverified legacy binaries explicitly. Permanent purge requires explicit confirmation, revision, and live link count verification, respects export pins, executes in bounded batches, and anonymizes historical chat references so purged filenames are not retained.

## Reporting

Please report vulnerabilities privately via GitHub Security Advisories.
