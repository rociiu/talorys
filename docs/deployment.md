# Deployment

## One command

```bash
npx create-talorys@latest
```

### Steps the installer performs

| Step | Implementation |
| --- | --- |
| Check Node.js ≥ 22.12, templates, bundled Wrangler | `requirements.ts`, `scaffold.ts` |
| Detect global `wrangler` / `cf` (informational) | `requirements.ts` |
| Verify login or open browser OAuth (`wrangler login`) | `install.ts › ensureAuthenticated` |
| Choose account (`wrangler whoami --json`) | `install.ts › chooseAccount` |
| Allocate collision-free names | `install.ts › allocateNames` |
| Prompt for password (hidden, strength-checked) | `ui.ts`, `secrets.ts` |
| Write manifest `talorys.json` (no secrets) | `manifest.ts` |
| Optionally verify or create private R2 bucket (only when opted in) | `capabilities/files.ts` |
| Write Worker bundle, frontend, generated `wrangler.jsonc` files | `scaffold.ts`, `config.ts` |
| Check the Workers AI model exists (no inference) | `wrangler ai models schema` |
| Create an empty Worker with both URL flags disabled and verify its identity and settings | Cloudflare Workers API via Wrangler credentials |
| Deploy the private Worker (creates the SQLite DO on first deploy) | `wrangler deploy` |
| Store `OWNER_PASSWORD_HASH`, `SESSION_SECRET`, Web Push keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`), `MCP_CREDENTIAL_KEY` and `EVENT_CREDENTIAL_KEY` via stdin | `wrangler secret bulk` |
| Create/reconcile the Pages project and deploy it | Cloudflare Pages Projects API, `wrangler pages deploy` |
| Verify through the public URL | `verify.ts` |

### First deployment and recovery

The installer uses the [Workers API](https://developers.cloudflare.com/api/workers/methods/create/)
with the selected account and Wrangler login (Workers Scripts Write). It sets
both `subdomain.enabled` and `subdomain.previews_enabled` to false at creation,
before uploading any code. Wrangler still performs the deployment, including
the first SQLite migration and binding together.

The installer reads both settings before uploading, after deployment and after
configuring secrets, before publishing Pages. These checks sample Cloudflare's
configuration. They cannot establish continuous edge routing history. During
setup the backend returns HTTP 503 for API requests until owner credentials
and the session secret are configured, before accessing the Durable Object.

Keep `talorys.json` and retry in the same directory after an interruption. The
manifest records the Worker ID, or a temporary creation tag if the create
response was lost. Older installations record the ID on their next update.
An empty Worker can resume without an active version. If the ID differs,
check the account and restore the correct manifest. If a URL is enabled,
disable both workers.dev and Preview URLs in the Worker settings, then run
`npx create-talorys@latest doctor` and retry. The installer stops if either
setting cannot be verified.

### Generated Worker config

```jsonc
{
  "name": "talorys-<id>-agent",
  "main": "worker.js",
  "compatibility_date": "2026-10-01",
  "compatibility_flags": ["nodejs_compat"],
  "workers_dev": false,
  "preview_urls": false,
  "ai": { "binding": "AI" },
  // Present only when optional Files (R2) storage is enabled:
  // "r2_buckets": [{ "binding": "FILES", "bucket_name": "talorys-<id>-files" }],
  "durable_objects": { "bindings": [{ "name": "TalorysAgent", "class_name": "TalorysAgent" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["TalorysAgent"] }],
  "vars": { "TALORYS_INSTALLATION_ID": "…", "TALORYS_DEPLOYED_VERSION": "…", "TALORYS_DEFAULT_TIMEZONE": "…", "TALORYS_AGENT_NAME": "…" }
}
```

### Generated Pages config

```jsonc
{
  "name": "talorys-<id>-web",
  "pages_build_output_dir": "./dist",
  "compatibility_date": "2026-10-01",
  "services": [{ "binding": "AGENT", "service": "talorys-<id>-agent" }]
}
```

## One Worker, without Pages

`apps/agent/wrangler.standalone.jsonc` deploys the agent Worker with the web UI
as static assets, so one Worker serves both. Use it with tools that deploy a
single Worker:

```bash
npm run build -w @talorys/web
cd apps/agent
npx wrangler secret put OWNER_PASSWORD -c wrangler.standalone.jsonc
npx wrangler secret put SESSION_SECRET -c wrangler.standalone.jsonc   # 32+ random characters
# Optional: only if enabling R2-backed Files (also uncomment r2_buckets in wrangler.standalone.jsonc)
# npx wrangler r2 bucket create talorys-files
npx wrangler deploy -c wrangler.standalone.jsonc
```

Push notifications are optional here; see [Push notifications](#push-notifications)
to add the keys. To connect MCP servers that need a token, also set
`MCP_CREDENTIAL_KEY` (see [Remote MCP servers](mcp.md#configuration)). To add
GitHub webhook sources with encrypted signing secrets, set `EVENT_CREDENTIAL_KEY`
(see [Event Ingestion Pipeline](event-ingestion.md)). For web
search, set `TAVILY_API_KEY` or `EXA_API_KEY`, or optionally `YDC_API_KEY` for
You.com or `KEENABLE_API_KEY` for Keenable, which also work without a key (see [Web search](web-search.md)). To enable optional Files storage, create a private R2 bucket and uncomment the `FILES` binding in `wrangler.standalone.jsonc` (see [Files](files.md)).

`OWNER_PASSWORD` is the plain password, for deploys that cannot hash it
beforehand. It must pass the installer's strength check (10+ characters, mixed
classes or 16+ characters, no common words); a weak one counts as not configured
and `/api/health` reports `"password": false`. When `OWNER_PASSWORD_HASH` is set,
it takes precedence.

In this mode, changing `SESSION_SECRET` also discards a password changed in the
UI: login reverts to `OWNER_PASSWORD`, and every device is signed out.

The config names the Worker `talorys`, and `wrangler deploy` replaces any Worker
of that name in the account. Change `name` (or pass `--name`) to deploy under
another one.

## Push notifications

Web Push needs a VAPID key pair stored as two Worker secrets. The installer
creates them on a fresh install, and `npx create-talorys@latest update` adds
them to an installation made before push existed. Existing keys are never
replaced, because new keys would disconnect every subscribed device.

Without the keys everything else works: `/api/health` reports `"push": false`
and Settings shows push as unavailable. To add them by hand (for example to a
one-Worker deploy), generate a P-256 pair in the usual base64url form, such as
with `npx web-push generate-vapid-keys`, and store both:

```bash
npx wrangler secret put VAPID_PUBLIC_KEY    # add -c wrangler.standalone.jsonc for a one-Worker deploy
npx wrangler secret put VAPID_PRIVATE_KEY
```

The optional `VAPID_SUBJECT` (`mailto:you@example.com` or an `https://` URL)
is the contact push services see. It defaults to the app's own URL as recorded
when each device subscribed. Set it with `npx wrangler secret put VAPID_SUBJECT`;
a plain variable would be dropped when an update regenerates the Worker config.

### Verify a deployment on real Chrome

Mocked `PushManager` tests cannot prove connectivity to Google's push service.
After deploying the Worker and frontend from the same release, verify both
Windows Chrome and physical Android Chrome over HTTPS:

1. Sign in and open **Settings → General → Push notifications**. In Chrome's
   site settings, set Notifications to **Ask** for the Talorys origin. Confirm
   `/sw.js` loads, and in `chrome://serviceworker-internals` or DevTools confirm
   the root-scope worker is activated.
2. Turn on **Push notifications on this device**. The status should progress
   through **Turning on…** to **On** only after the browser grants permission
   and `POST /api/push/subscriptions` succeeds. The device list should gain one
   device marked **This device**, not a duplicate on repeated attempts.
3. Reload the page. The status should check the existing browser subscription
   and return to **On**. Remove that device from another session and reload:
   the switch must return to **Off** even though Chrome retains its browser
   subscription. Turning it on must reuse that subscription.
4. Use **Send a test**, including once with Talorys closed. Confirm a system
   notification arrives and its click opens the same-origin Talorys app.
5. Turn the switch off. Both the device row and browser subscription should be
   removed. Re-enable and repeat the test notification.
6. In DevTools, block the subscription request or make it fail once. A visible
   **backend** error must remain until dismissed, and **Retry** must make one
   new request; there must be no automatic retry loop. Also test denied
   notification permission and confirm the site-settings guidance appears.
7. To check the storage regression, deny storage writes in the test profile
   (or temporarily throw from `Storage.prototype.setItem` in DevTools), then
   register. The current session must still show **On** after backend success;
   after restoring storage, reload must reconcile to the same state.

On Android, use production Chrome with Google services and network access
available. If Chrome reports `Registration failed - push service error`, check
Google Play services, restricted data/battery settings, VPN/firewall policy,
and ordinary connectivity before treating it as a Talorys backend failure.
On Windows, similarly check Chrome background operation and enterprise policy.

Cloudflare Web Analytics is independent of registration. With the existing
`script-src 'self'` policy, Cloudflare's optional injected beacon may report a
CSP violation while push still works; do not relax the application CSP to hide
that message. Test with the analytics injection temporarily disabled if the
extra console messages make diagnosis unclear. Never include subscription
endpoints, keys, cookies, or session tokens in bug reports.

Test VAPID rotation only on a disposable staging installation: after rotating
keys, the old browser subscription must not be shown as confirmed; one manual
attempt should replace it and register the new endpoint without exceeding the
device limit. Existing production keys should not be rotated for this test.

## Idempotency and recovery

- The manifest records the installation id; re-runs reuse the same names.
- Secrets that already exist are never overwritten (the password is not re-asked).
- Existing Pages projects are reused; Workers are updated in place.
- Failures mark the manifest `failed` with completed steps; re-running resumes.
- The installer never runs delete commands.
- A non-empty directory without a manifest is refused, so nothing unrelated is overwritten.
- New resource names are checked against existing Workers and Pages projects.

## Updates

`npx create-talorys@latest update` refreshes artifacts, keeps the same names
and Durable Object class, appends (never edits) migrations, keeps secrets, and
re-verifies. Schema migrations run transactionally inside the Durable Object.

Version 1 manifests from 0.1.7, 0.1.8, 0.5.0 and 0.6.0 need no edits. The installer
matches the account, names, active installation ID, Durable Object binding
and Pages URL. It records immutable Worker and Pages IDs on the first successful
preflight. Keep the original directory, including `talorys.json`. Older
installations without a recorded URL must have a unique matching Pages project
and pages.dev domain. An ambiguous lookup stops the update.

If the recorded Worker has public URLs, run `doctor` to inspect the problem.
For a manifest with a pinned Worker ID, `update --disable-worker-urls` explicitly
authorizes disabling **both** workers.dev and Preview URLs. This affects anyone
using those URLs directly. The flag targets the subdomain settings only and the
installer reads them back before uploading code. `--yes` alone never grants
this permission. For an unpinned installation, use the dashboard procedure
above. This check does not inspect independent custom routes or domains.

Before creating a direct-upload Pages project, the installer saves a random
`pages_creation_tag` and sends it as a production variable with the
[create request](https://developers.cloudflare.com/api/resources/pages/subresources/projects/methods/create/).
An interrupted request can be reconciled by reading the marker back. Once
pinned, `pages_project_id` and the original pages.dev URL survive retries.
Wrangler can replace the marker when it publishes the frontend. The installer
[checks the project](https://developers.cloudflare.com/api/resources/pages/subresources/projects/methods/get/)
before and after upload. A legacy deployment also needs the matching production
AGENT binding. These checks cannot establish the history of an unpinned
project or prevent an independent administrator changing it during upload.
See [recovery instructions](troubleshooting.md#installation) for missing markers.

Install, update, Files enablement and password reset share an exclusive sibling
`.talorys.lock` directory. Paths through symbolic links resolve to the same lock.
After a crash, check the PID in its marker and confirm the installer and Wrangler
children have exited before removing only the stale lock. Older locks may be
files. Independent installation directories and separate machines cannot
coordinate through this lock.

## Files library (optional Cloudflare R2)

Core installations and default unattended updates (`update --yes`) run on Cloudflare Workers Free with no R2 bucket or billing acknowledgment required.

- **Fresh install with Files**: pass `--files` (interactive confirmation, or `--yes --files --accept-r2-billing` unattended). Pass `--no-files` to skip and remember the choice. On install and update, `--accept-r2-billing` requires `--files`. The `enable files` command already opts in.
- **Enable later on an existing install**: run `npx create-talorys@latest enable files` (or `enable files --yes --accept-r2-billing` unattended).
- **Interactive updates without Files**: default to **Update without Files** and remember declined choices; declining billing or encountering an R2 permission denial during first-time setup lets deployment continue without Files.
- **Existing Files installations**: updates always preserve the existing bucket and data (even if `--no-files` is passed) and **fail closed** if a previously provisioned bucket is missing in Cloudflare (never silently creating a blank replacement).

Provisioning creates one private R2 Standard bucket bound only to the agent Worker (`FILES`),
persists the bucket name before creation for crash-safe resume, and refuses to adopt unexpected
pre-existing buckets. Bounded multipart binary backups for large libraries (with explicit `0`/`1`/`2` exit codes and `--allow-partial`) are supported via `npx create-talorys@latest backup-files` and `restore-files`.
See [docs/files.md](files.md).

## Permissions

OAuth login (default) uses Wrangler's standard scopes. API tokens need Workers
Scripts:Edit, Cloudflare Pages:Edit, Workers AI:Read, and Account Settings:Read
(add `Account › Workers R2 Storage › Edit` only when provisioning or updating
optional Files storage).
The installer uses [Wrangler’s selected credentials](https://developers.cloudflare.com/workers/wrangler/commands/general/#auth-token).
The bundled CLI checks a complete `CLOUDFLARE_API_KEY` and `CLOUDFLARE_EMAIL`
pair first, then `CLOUDFLARE_API_TOKEN`, then the stored OAuth session.
Wrangler refreshes expired OAuth access tokens when possible. Use a scoped
API token for automation. Existing global key users can keep using their key.
The [Worker API](https://developers.cloudflare.com/api/workers/methods/create/)
accepts both the key/email pair and bearer credentials. Avoid running
`wrangler auth token` in a log or sharing its output.

For proxy networks set `HTTPS_PROXY` or `HTTP_PROXY` and a comma-separated
`NO_PROXY` list for direct connections. Lowercase equivalents are supported.
Set [NODE_EXTRA_CA_CERTS](https://nodejs.org/download/release/v22.12.0/docs/api/cli.html#node_extra_ca_certsfile)
to a trusted PEM file before launching Node if the organization uses a private
CA. Certificate verification stays enabled. Worker API requests refuse
redirects, and the installer uses request-specific proxy settings.

## Publishing the npm package (maintainers)

Start from a clean checkout of the merged release commit on `main`. Check that
`CHANGELOG.md` has a section headed `## X.Y.Z — YYYY-MM-DD` for the package
version. Sign in to npm and verify that `gh auth status` shows an account with
write access to `rociiu/talorys`.

```bash
npm run build -w create-talorys   # builds dist/ and templates/
npm run test:pack                 # verifies the tarball outside the monorepo
cd packages/create-talorys && npm publish
```

`TALORYS_VERSION` in `packages/shared/src/constants.ts` must equal the package version.

After a stable publish to npm's `latest` tag, the `postpublish` hook verifies
that npm's `gitHead` matches HEAD and creates the latest GitHub release with
the tag `create-talorys@X.Y.Z` and that version's changelog notes. Dry runs,
prereleases, and other distribution tags skip this step.

If the hook fails, npm may already have published the package. Check
`npm view create-talorys@latest version gitHead` first. From the matching commit,
retry only the GitHub step with `npm run postpublish -w create-talorys` at the
repository root. An existing release is left unchanged.

## Real-account smoke test

Build first with `npm run build`. CI only deploys when you manually run the workflow with `real_smoke` enabled. That run requests cleanup automatically. For local runs set `TALORYS_SMOKE_CLEANUP=1` to remove confirmed resources. Otherwise the script prints removal commands. After an interrupted deployment verify ownership of any unconfirmed resources before removing them. Failed cleanup returns a failure and keeps the local manifest. An R2 bucket must be empty before deletion.

```bash
CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… npm run test:smoke
# add TALORYS_SMOKE_FILES=1 to also run `enable files --accept-r2-billing` and full R2 Files checks (acknowledges possible R2 charges)
# add TALORYS_SMOKE_AI=1 to include one streamed Workers AI chat turn
```

### Release upgrade tests

Run `npm run build`, then `npm run test:pack -w create-talorys -- --upgrades`
to install the four published releases and the candidate tarball in temporary
directories. Cloudflare provisioning is simulated. The actual Worker bundles
also run in local workerd with persistent SQLite and, for 0.6.0, local R2.

For a disposable **live** deployment set the account ID and API token in
the environment, then run the following in an isolated account.

```bash
TALORYS_SMOKE_FROM=0.6.0 TALORYS_SMOKE_CLEANUP=1 npm run test:smoke
```

Select `0.1.7`, `0.1.8` or `0.5.0` for an earlier release, or omit `TALORYS_SMOKE_FROM`
to start with the candidate. The test installs the package, seeds data and
an authenticated session, applies the packaged update twice, compares
resource identities and records, and runs doctor. The test checks namespace
metadata with the Cloudflare account API. Historical versions use their own
deployment procedures. With explicit R2 billing consent, adding
`TALORYS_SMOKE_FILES=1` to the 0.6.0 run also uploads a file before upgrading
and downloads it after each update. Leave it unset for the default test.


### Standalone release dependency check

Before publishing, install the packed tarball in a new empty project with
`npm install --omit=dev /path/to/create-talorys.tgz`, then run `npm ls ws` and
`npm audit --omit=dev`. The repository override selects ws 8.23.4 for Miniflare.
[npm overrides](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#overrides)
only apply at the consumer root. Wrangler 4.171.0 and 4.177.0 contain bundled
ws 8.23.1 code and depend on Miniflare releases that also pin 8.23.1.
The four high-severity WebSocket denial-of-service advisories affect tooling.
Normal installation does not start a dev server, profiler or log tail.
Hold publication until a compatible Wrangler includes a patched implementation
and resolves a patched Miniflare dependency (ws 8.23.4 or later). Inspect
the Wrangler bundle independently of the audit and rerun the Node 22.12
package and upgrade matrix.
