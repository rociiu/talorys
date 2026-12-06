# Event Ingestion Pipeline

Talorys can receive, validate, filter, and act on webhook events from external applications — entirely inside **your own Cloudflare account**, using your existing SQLite-backed Durable Object and Agents SDK scheduling alarms. No Cloudflare Queues, Workflows, KV, D1, R2, or external relay services are required.

---

## 1. Architecture

```text
External Application (GitHub, Home Assistant, iOS Shortcuts, custom script)
        │
        ▼  HTTPS POST /api/events/ingest/{sourceId}
Pages Function (/api/* service binding)
        │
        ▼
Private Agent Worker → TalorysAgent (SQLite Durable Object)
        │
        ├─ 1. Auth-failure throttle & bounded raw body reader
        ├─ 2. Source-scoped authentication (Bearer HMAC or GitHub HMAC-SHA256)
        ├─ 3. Adapter normalization, payload bounds & sensitive-field redaction
        ├─ 4. Deduplication on (source_id, external_id) & rate limits
        ├─ 5. Persist to SQLite (tal_events) & arm coalesced SDK schedule
        └─ 6. Return HTTP 202 Accepted immediately (never waits for AI)
        │
        ▼  Asynchronous coalesced dispatcher (Durable Object alarm)
        ├─ Lease-based claim + startup reconciliation
        ├─ Optional AI classification (off by default, strict Zod + daily budget)
        ├─ Deterministic rule engine (Trigger → Conditions → Ordered Actions)
        ├─ Atomic idempotent action execution (Tasks, Notes, Notifications,
        │    Memory Proposals, Activity, Ignore)
        └─ Bounded retention cleanup
```

Because every accepted event is persisted to SQLite and scheduled via a coalesced Agents SDK alarm before HTTP `202` is returned, events survive browser disconnects, Worker restarts, and deployments.

---

## 2. Event Sources

Create and manage sources under **Events → Sources** (owner session + CSRF required).

Supported source types:

| Source type | Authentication | Body limit | Notes |
| --- | --- | --- | --- |
| `generic` | `Authorization: Bearer <token>` | 32 KiB | Standard JSON webhook |
| `github` | `X-Hub-Signature-256` (HMAC-SHA256) | 256 KiB | Dedicated GitHub normalizer + `ping` handling |
| `home_assistant` | `Authorization: Bearer <token>` | 32 KiB | Uses generic JSON endpoint |
| `ios_shortcuts` | `Authorization: Bearer <token>` | 32 KiB | Uses generic JSON endpoint |
| `custom` | `Authorization: Bearer <token>` | 32 KiB | Uses generic JSON endpoint |

### Source lifecycle & authorization revisions

Talorys tracks two independent revisions per event source:

- **`credential_revision`**: incremented only when rotating a source's bearer token or webhook signing secret. It invalidates obsolete webhook credentials (including in-flight deliveries) **without** cancelling already accepted and authorized events.
- **`authorization_revision`**: incremented when security-sensitive source permissions change (disabling, re-enabling, editing `allowed_event_types`, or toggling `ai_classification_enabled`). Metadata edits (`name`, `description`, `rate_limit_per_min`, `retention_days`) preserve both revisions.

Lifecycle operations:

- **Disable**: immediately rejects new incoming deliveries (`403` for authenticated callers), increments `authorization_revision`, cancels pending, running, failed/retryable, and awaiting-approval actions for that source, and reconciles affected events without deleting already created data. Re-enabling the source increments `authorization_revision` again and never revives previously cancelled actions.
- **Rotate credential**: increments `credential_revision` and mints a new 256-bit secret immediately, revoking the old one (even for in-flight deliveries verified before rotation) while preserving previously accepted events. The new credential is shown once.
- **Delete**: deletes the source (immediately revoking credentials), disables rules scoped to that source, cancels unfinished/failed actions and outstanding approvals, and retains historical events for inspection.
- **Test connection**: verifies that a source is enabled and has a valid credential without inserting events, matching rules, or creating tasks/notes/notifications.
- **Send test event**: requires explicit confirmation and sends a real `test.event` marked (`Test`) through the live pipeline (subject to normal rate/queue limits), executing any enabled matching rules.

---

## 3. Authentication & Security Boundaries

### Generic Bearer authentication (`generic`, `home_assistant`, `ios_shortcuts`, `custom`)

- Generates a 256-bit random token prefixed with `tev_` (distinct from personal access tokens `tal_`).
- Stored only as a source-bound keyed digest `HMAC-SHA256(SESSION_SECRET, "event-source-token:" + sourceId + ":" + token)`.
- Verified using timing-safe comparison.
- **Scoped strictly to `POST /api/events/ingest/{sourceId}`**. An event token cannot read or write tasks, notes, memories, settings, or `/api/events/*` management routes (`401`).
- Personal access tokens (`tal_`) cannot invoke `/api/events/ingest/{sourceId}` (`401`) or `/api/events/*` owner routes (`403`).

### GitHub HMAC-SHA256 authentication (`github`)

- Verifies `X-Hub-Signature-256` (`sha256=<64 hex>`) against the **original raw request bytes** before parsing JSON, using timing-safe comparison.
- Uses `X-GitHub-Delivery` for deduplication and `X-GitHub-Event` to determine the normalized event type.
- Handles `ping` deliveries as connection verification without persisting rows to `tal_events`, invoking rules/AI, or growing history, while still enforcing per-source rate limits.
- Signing secrets are AES-256-GCM encrypted at rest under `EVENT_CREDENTIAL_KEY` (bound to `sourceId` as associated data). Run `npx create-talorys update` if an older installation is missing `EVENT_CREDENTIAL_KEY`.

### Non-enumeration & privacy

- Unauthorized callers receive an identical `401 UNAUTHORIZED` response regardless of whether `sourceId` exists.
- Credentials never appear in source listings, error responses, logs, backups, or AI prompts.
- Known sensitive payload keys (`password`, `secret`, `token`, `api_key`, `authorization`, `cookie`, `private_key`, etc.) are automatically replaced with `"[REDACTED]"`.

---

## 4. Generic Webhook API

```http
POST https://<your-talorys-url>/api/events/ingest/<sourceId>
Authorization: Bearer <EVENT_SOURCE_TOKEN>
Content-Type: application/json
```

Request body:

```json
{
  "type": "pull_request.opened",
  "external_id": "pr-125",
  "title": "Improve memory recall",
  "description": "Adds hybrid semantic scoring.",
  "occurred_at": "2026-12-06T09:00:00Z",
  "payload": {
    "repository": "rociiu/talorys",
    "number": 125
  }
}
```

- `type` (required): event type string (1–120 chars, `[a-zA-Z0-9._:/-]`).
- `external_id` (required): stable idempotency identifier (1–200 chars). May alternatively be sent via the `Idempotency-Key` HTTP header.
- `title` (required): concise summary (1–200 chars).
- `description` (optional): additional text (up to 2,000 chars).
- `occurred_at` (optional): valid ISO-8601 timestamp with UTC offset.
- `payload` (optional): JSON object (max depth 8, max 64 keys/object, max 50 items/array, max 4,000 chars/string, max 16 KiB serialized).

Responses:

| Status | Meaning |
| --- | --- |
| `202 Accepted` | Newly accepted event persisted as `pending` and scheduled for processing. |
| `200 OK` | Authenticated duplicate delivery (`duplicate: true`) or GitHub `ping` (`ping: true`). |
| `400 Bad Request` | Malformed JSON, oversized body, unknown fields, invalid date, or payload limit exceeded. |
| `401 Unauthorized` | Missing, invalid, rotated, or revoked credential, or unknown source ID. |
| `403 Forbidden` | Authenticated source is disabled, or event type is not in `allowed_event_types`. |
| `429 Too Many Requests` | Per-source rate limit, global daily limit, pending queue ceiling, or failed-auth throttle (`Retry-After` header included). |
| `503 Service Unavailable` | Event was persisted to SQLite, but background alarm scheduling failed temporarily (`Retry-After` included). Retrying with the same `external_id` recovers scheduling without duplicating the event or actions. |

Example `202` response:

```json
{
  "accepted": true,
  "event_id": "9f6c3d0c-2c6a-4c32-8a45-8f5b8f2d1a01",
  "status": "pending",
  "duplicate": false
}
```

---

## 5. Integration Examples

Replace `https://YOUR_TALORYS_URL`, `YOUR_SOURCE_ID`, and `YOUR_EVENT_SOURCE_TOKEN` with your values. Never commit real credentials.

### cURL

```bash
curl -X POST "https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID" \
  -H "Authorization: Bearer YOUR_EVENT_SOURCE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "milestone.completed",
    "external_id": "milestone-2026-q4",
    "title": "Shipped v0.4 release",
    "occurred_at": "2026-12-06T09:00:00Z",
    "payload": {
      "project": "talorys",
      "version": "0.4.0"
    }
  }'
```

### JavaScript / TypeScript (`fetch`)

```javascript
const res = await fetch("https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_EVENT_SOURCE_TOKEN",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    type: "deployment.finished",
    external_id: `deploy-${Date.now()}`,
    title: "Production deploy succeeded",
    payload: { service: "web", environment: "production" },
  }),
});
console.log(res.status, await res.json());
```

### Python (`urllib`)

```python
import json
import urllib.request

payload = {
    "type": "backup.completed",
    "external_id": "nightly-2026-12-06",
    "title": "NAS nightly backup succeeded",
    "payload": {"size_gb": 128, "duration_sec": 410},
}

req = urllib.request.Request(
    "https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID",
    data=json.dumps(payload).encode("utf-8"),
    headers={
        "Authorization": "Bearer YOUR_EVENT_SOURCE_TOKEN",
        "Content-Type": "application/json",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=10) as resp:
    print(resp.status, resp.read().decode("utf-8"))
```

### Go

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
)

func main() {
	body, _ := json.Marshal(map[string]any{
		"type":        "build.failed",
		"external_id": "build-4821",
		"title":       "Release build failed",
		"payload":     map[string]any{"branch": "main", "exit_code": 1},
	})
	req, _ := http.NewRequest("POST", "https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer YOUR_EVENT_SOURCE_TOKEN")
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	fmt.Println("Status:", resp.StatusCode)
}
```

### Ruby

```ruby
require "net/http"
require "json"
require "uri"

uri = URI("https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID")
req = Net::HTTP::Post.new(uri)
req["Authorization"] = "Bearer YOUR_EVENT_SOURCE_TOKEN"
req["Content-Type"] = "application/json"
req.body = JSON.generate({
  type: "media.played",
  external_id: "track-2026-12-06-0900",
  title: "Listened to Ambient Study Mix",
  payload: { artist: "Various Artists", minutes: 42 }
})

res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: true) { |http| http.request(req) }
puts "#{res.code} #{res.body}"
```

---

## 6. Dedicated Integrations

### GitHub

1. In Talorys, open **Events → Sources → New source**, select **GitHub**, and save.
2. Copy the **Ingestion URL** and one-time **GitHub Webhook Secret**.
3. In your GitHub repository: **Settings → Webhooks → Add webhook**:
   - **Payload URL**: `https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID`
   - **Content type**: `application/json`
   - **Secret**: `<YOUR_GITHUB_WEBHOOK_SECRET>`
   - **Events**: Pull requests, Issues, Pushes, Workflow runs, Releases.
4. Open **Events → Rules** and choose from the four built-in GitHub templates (review before saving):
   - New pull request → Create review task
   - Failed CI workflow → Send notification
   - New issue → Create triage task
   - New release → Record activity

Normalized GitHub event types: `pull_request.opened`, `pull_request.reopened`, `pull_request.closed`, `issues.opened`, `issues.closed`, `push`, `workflow_run.completed`, `release.published`. Only relevant structured fields are persisted — full raw GitHub webhook bodies are discarded, and Talorys never fetches diffs, comments, or external URLs.

### Home Assistant

Add a `rest_command` to `configuration.yaml` (store the token in `secrets.yaml`):

```yaml
rest_command:
  talorys_event:
    url: "https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID"
    method: POST
    headers:
      Authorization: !secret talorys_event_bearer
      Content-Type: "application/json"
    payload: >
      {
        "type": "{{ event_type }}",
        "external_id": "{{ external_id }}",
        "title": "{{ title }}",
        "payload": {
          "entity_id": "{{ entity_id }}",
          "state": "{{ state }}"
        }
      }
```

Example Home Assistant automation:

```yaml
automation:
  - alias: "Notify Talorys when garage door stays open"
    trigger:
      - platform: state
        entity_id: cover.garage_door
        to: "open"
        for: "00:10:00"
    action:
      - service: rest_command.talorys_event
        data:
          event_type: "home.garage_door_open"
          external_id: "garage-{{ now().strftime('%Y%m%d%H%M') }}"
          title: "Garage door has been open for 10 minutes"
          entity_id: "cover.garage_door"
          state: "open"
```

### iOS Shortcuts

1. Create an **iOS Shortcuts** source in **Events → Sources** and copy the URL and token.
2. In the Apple Shortcuts app, create a new shortcut:
   - **Ask for Input** (Text) → prompt `"Capture idea"`.
   - **Generate UUID** (or format current date as ISO timestamp) for `external_id`.
   - **Get Contents of URL**:
     - URL: `https://YOUR_TALORYS_URL/api/events/ingest/YOUR_SOURCE_ID`
     - Method: `POST`
     - Headers: `Authorization: Bearer YOUR_EVENT_SOURCE_TOKEN`, `Content-Type: application/json`
     - Request Body: **JSON** with keys `type` (`capture.idea`), `external_id` (UUID), `title` (Provided Input), `payload` (`{"device": "iPhone"}`).
3. Add a Talorys rule matching `capture.idea` → **Create note** with Title `{{title}}`.

---

## 7. Deterministic Event Rules & Templates

Rules run without AI using a **Trigger → Conditions → Ordered Actions** model.

- **Ordering**: rules evaluate deterministically by `priority ASC, created_at ASC, id ASC`.
- **Event type patterns**: exact match (`pull_request.opened`), prefix wildcard (`pull_request.*`), or `*` (all events).
- **Condition operators**: `equals`, `not_equals`, `contains`, `starts_with`, `ends_with`, `gt`, `lt`, `exists`, `not_exists`, `in`, grouped with `AND` / `OR` (max depth 3, max 20 conditions). No regex, `eval`, or scripts.
- **Supported actions** (max 5 per rule):
  - **Create task** — title, description, priority, optional project, relative due date (`today`, `tomorrow`, `in_3_days`, `in_7_days`).
  - **Create note** — title, markdown content, optional project.
  - **Send notification** — title, message, internal Talorys destination path (persisted in Notification Center + Web Push).
  - **Propose memory** — creates a reviewable approval request; approved memories pass through `MemoryHistoryService` with `source = "event"`.
  - **Record activity** — logs an activity summary without creating entities or sending notifications.
  - **Ignore event** — stops subsequent automatic actions for the event and marks any remaining pending planned actions `skipped`. Earlier already-completed or failed effects are preserved in the aggregate event status rather than hidden.
- **Safe template syntax**: `{{title}}`, `{{description}}`, `{{source_name}}`, `{{source_type}}`, `{{event_type}}`, `{{external_id}}`, `{{occurred_at}}`, `{{received_at}}`, `{{payload.field}}`, `{{payload.nested.0}}`. Substitutes strings, numbers, and booleans only; missing fields render empty; prototype properties are blocked; outputs are length-bounded and validated with entity Zod schemas.
- **Rule versions, stable execution plans, action ceilings & preview**: editing a rule's trigger, conditions, actions, enabled state, or AI toggle increments its `version` and cancels unfinished, failed, and awaiting-approval runs from earlier versions. Each event persists its action execution plan once (`eventId:ruleId:actionId`) inside an atomic claim-fenced SQLite transaction before side effects run (up to 15 actions per event; if matching rules exceed the ceiling, excess actions are omitted and recorded in `plan_warning`). Manual retry resumes only remaining authorized eligible actions from the existing valid plan (it never reauthorizes revoked actions or replays cancelled events). **Preview rule** tests matching and template rendering with zero side effects.

---

## 8. Processing Lifecycle, Retries, Rate Limits & Retention

### Event statuses

`pending` → `processing` → `completed` | `partially_failed` | `ignored` | `awaiting_approval` | `retry_scheduled` | `failed` | `cancelled`

When a multi-action event succeeds on some actions and permanently fails on another, its status is `partially_failed` (distinct from `completed` and full `failed`). Retrying a `partially_failed` event preserves already-succeeded actions without duplicating them.

### Retries, crash recovery & delivery guarantees

- Retryable failures reschedule with backoff: **1 minute** after attempt 1, **5 minutes** after attempt 2, then **failed** (or `partially_failed`) on attempt 3.
- Every action execution uses a stable execution identity (`eventId:ruleId:actionId`) separate from its authorization generation (`source_auth_revision` + `rule_version`) and commits DB-local side effects (including memory approvals) atomically inside one SQLite transaction. Within this documented single-DO execution model, local entity creation is idempotent across retries and restarts.
- **Notification & Web Push delivery**: internal notification creation and action-run completion commit atomically inside SQLite and are idempotent across retries. External Web Push delivery starts strictly **after** SQLite commit and is **best-effort**: a push relay failure or Worker interruption may drop external delivery without durable push retries or acknowledgements, while the committed internal notification remains available in Notification Center and retrying the event never duplicates it.
- **Coalesced scheduling & recovery**: a serialized scheduler maintains one authoritative event dispatcher alarm per Durable Object, creates a replacement alarm before cancelling the old one, ignores stale fired alarm IDs, and reconciles actual alarm availability on duplicate deliveries (even if `scheduling_state` was already `scheduled`) while preserving retry backoff. Expired processing leases recover on `TalorysAgent.onStart()` and during normal alarm ticks without interfering with `AutomationService` schedules.
- **Approval expiration & retention**: approvals expire after 7 days; expiration is enforced authoritatively when attempting approval and reconciled lazily whenever owner Events/Today views are read (so idle installations never present expired approvals as actionable). Physical deletion of expired event history, dedup tombstones (`tal_event_dedup`), and UTF-8 byte-ceiling pruning (`length(cast(payload AS BLOB))`) is opportunistic and runs bounded batches during ingestion, dispatch, and startup.
- Failure notifications are rate-limited (15-minute per-source cooldown, max 5/day) to prevent alert storms.

### Default resource ceilings (Free-tier safe)

| Limit | Default |
| --- | --- |
| Active event sources | 10 |
| Per-source rate limit | 30 / minute (configurable up to 120) |
| Global accepted events | 500 / day |
| Pending event queue | 200 |
| Enabled rules | 50 |
| Actions per rule | 5 |
| Processing attempts | 3 |
| Retained event history | 30 days (1–90 configurable per source), max 10,000 events / 32 MiB payloads |
| Optional AI classifications | 50 / day (also counts toward global daily AI cap) |

---

## 9. Optional AI Classification

Disabled by default. Enable per source or per rule when desired.

- Uses your existing Workers AI binding (`AIProvider`), bounded tokens (`maxOutputTokens: 220`, `temperature: 0`), zero tools, and strict Zod output validation.
- Wraps event content in `<untrusted_event>` markers with instructions to ignore embedded commands; prompt-injection attempts remain inert.
- Persists classification results once per event so retries never repeat inference.
- AI can **suggest** an action, never **authorize** one: suggestions outside explicit rules wait in **Pending event approvals** for your click.
- When AI is unavailable, disabled, or out of budget, deterministic rules continue working normally.

---

## 10. Backups & Troubleshooting

- **Backups**: export event source metadata, rules, history, and non-sensitive action runs — **never** bearer tokens, signing secrets, hashes, encryption keys, or active leases. Imported sources and rules arrive disabled; imported historical events are marked `is_imported = 1` with `scheduling_state = 'not_needed'` and never overwrite live events or block live deduplication; imported action runs may only reference imported events (`is_imported = 1`) and receive namespaced `import:` idempotency keys so untrusted backups cannot interfere with live events.
- **401 Unauthorized on webhook**: verify the URL matches the exact source ID, the token starts with `tev_` (not `tal_`), or for GitHub that the webhook secret matches and Content-Type is `application/json`.
- **403 Forbidden**: the source is disabled or the event type is filtered out by `allowed_event_types`.
- **GitHub source creation says `EVENT_CREDENTIAL_KEY` is missing**: run `npx create-talorys@latest update` from your `talorys/` directory to provision the key safely without touching existing secrets.
