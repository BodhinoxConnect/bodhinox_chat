# support-link/v1

The signed server-to-server link between **Bodhinox Chat** (`app.bodhinoxconnect.in`, repo `UDAY368/bodhinox_chat`) and the
**support app** (`support.bodhinoxconnect.in`, this repo). The same document and `docs/test-vectors.json` live in both
repos; both test suites check every vector. Change them together.

Ownership: the support app owns the ticket (status, priority, assignee, queue, tags, SLA, internal notes, macros, agents).
Chat owns the customer thread (member and Khaga messages, attachment bytes, drafts). Internal notes, reassign reasons and
staff emails are never shown to members. Every message keeps the UUID it was written with and both sides upsert on it.

## Endpoints

| Direction | Endpoint | Purpose |
| --- | --- | --- |
| Chat → support | `POST https://support.bodhinoxconnect.in/link/v1/events` | Events from chat (below) |
| Chat → support | `POST https://support.bodhinoxconnect.in/link/v1/stats` | Headline ticket counts for chat's platform console (read-only) |
| Support → chat | `POST https://app.bodhinoxconnect.in/api/support-link/v1/events` | Events from support (below) |
| Support → chat | `POST https://app.bodhinoxconnect.in/api/support-link/v1/files/url` | `{ attachment_id, account_id, conversation_id }` → `{ url, expires_at }`: a 5-minute presigned GET for one support object |
| Support → chat | `POST https://app.bodhinoxconnect.in/api/support-link/v1/changes` | `{ cursor }` → `{ events: [envelope], next_cursor, has_more }`: catch-up feed of chat's outbox events, oldest first |

`/link/v1/*` is outside `/api/`: no cookie, no Origin check; the signature is its only authentication. Nothing on the link
can assign, reply to or change a ticket from chat's side except through the customer events below.

## Signature

```
X-Khaga-Link-Signature: t=<unix seconds>,kid=<key id>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
```

- One secret per direction. Chat → support is signed with chat's `SUPPORT_LINK_SECRET_OUT` and verified with the support
  app's `LINK_SECRET_IN` (same value). Support → chat is signed with `LINK_SECRET_OUT` and verified with chat's
  `SUPPORT_LINK_SECRET_IN`. Secrets are at least 32 characters (generate 32 random bytes, hex).
- `kid` = `"k"` + the first 12 hex characters of `SHA-256("support-link/v1:kid:" + secret)`. Both sides derive it from the
  secret, so no key-id setting is needed. The receiver accepts the current and the next secret (`LINK_SECRET_IN_NEXT`,
  `SUPPORT_LINK_SECRET_IN_NEXT`) for rotation: set the receiver's `_NEXT`, then switch the sender, then promote.
- Receiver order: read the raw body (at most 256 KB, else 413 `too_large`); look up the key by `kid` (unknown → 401
  `bad_signature`); `t` within ±300 s (else 401 `stale`); constant-time compare (else 401 `bad_signature`).
- The HMAC is over the exact bytes received, never a re-serialised copy.

## Envelope

```json
{ "event_id": "uuid", "kind": "message.created", "occurred_at": "ISO 8601", "account_id": "uuid",
  "conversation_id": "uuid", "seq": 7, "data": { } }
```

- `event_id` is the idempotency key. The receiver inserts it into its receipts table and applies the event **in the same
  transaction**; a repeat returns 200 `{ "ok": true, "duplicate": true }` and changes nothing. Receipts are kept 30 days.
- `seq` counts per conversation and direction from 1. A gap is logged (code and event id only) and filled by redelivery
  or the catch-up pull; receivers order messages by the origin `occurred_at`, not arrival.
- `account_id` / `conversation_id` are `null` for `ping`; `conversation_id` is `null` for `workspace.deleted` and `member.deleted`.

Responses: 200 `{ ok: true }` after commit; 401 `bad_signature` / `stale`; 409 `unknown_conversation` (the conversation
has no ticket yet: retry later); 413 `too_large`; 422 `invalid`; 503 `link_disabled` (kill switch, or secrets not set).
A 409 or 422 rolls the receipt back, so a later redelivery is applied. Logs carry the code and `event_id` only, never bodies.

## Delivery (both senders)

The event row is written in the same transaction as the change it describes (support: `cs_outbox`; chat:
`support_link_outbox`). A sender posts it with a 5 s timeout; any 2xx (including `duplicate`) is delivered. Otherwise it
retries after 10 s, 1 min, 5 min, 20 min, 1 h, 2 h, 4 h: 8 attempts, about 7.5 h. Then the row is `failed` and is
**never cleared automatically**; an admin retries it (support: Link health → Retry, or **Not delivered · Retry** on the
reply). Events of one conversation are sent in order: a later event waits while an earlier one is retrying. An uncertain
outcome (timeout after the receiver committed) is safe to redeliver. Kill switch: `LINK_ENABLED=false` (support) /
`SUPPORT_LINK_ENABLED=false` (chat): inbound answers 503 and outbound events wait in the outbox.

Support app worker: every 2 s it claims up to 20 due rows with `UPDATE … WHERE event_id IN (SELECT … FOR UPDATE SKIP LOCKED)`
(a 60 s lease), so two instances never send the same row at once. Every 5 minutes it pulls `/changes` from its saved cursor
and applies each event through the same receiver (receipts dedupe the ones already delivered).

## Chat → support events

| kind | data |
| --- | --- |
| `ticket.created` | `requester { user_id, name, email, role }`, `workspace { name, plan, sub_status, locale, tz, created_at }`, `ticket { topic: question\|broken\|billing\|idea, subject ≤200 }`, `context { path, browser, os, viewport, build, at }`, `messages [message]` (≤200: the Khaga transcript and the member's hand-off message) |
| `message.created` | `message` |
| `conversation.resolved` | `{}` (the member marked it resolved; support sets Solved and does not echo `ticket.status`) |
| `conversation.reopened` | `{}` (Solved or Pending → Open; after Closed, a follow-up ticket) |
| `csat.submitted` | `{ ticket_key?, rating: good\|bad, comment ≤500 }` |
| `workspace.deleted` | `{}` (envelope `account_id`) |
| `member.deleted` | `{ user_id }` |
| `ping` | `{}` |

`message` = `{ id, kind: customer|khaga, body ≤4000, occurred_at, annotations [≤20 objects], attachments [≤5 { id, kind: file|screenshot, name, mime, size, width?, height? }] }`.
Annotation: `{ id, path, element { tag, role, label }, note, selector, rect, viewport, screenshot_id, captured_at }`.

`context.path` is the page path only; the support app also strips any query or hash it receives. Never sent: phone, IP,
raw user agent, full URLs, inbox or contact data, Khaga prompts or model metadata, unsent drafts.

Support app behaviour: `ticket.created` creates `CS-0001`-style ticket in the queue picked by the topic (question and idea
→ General, broken → Technical, billing → Billing), status New, priority Normal, tag = topic, and answers with
`ticket.queued`. A repeat for a conversation that already has a live ticket only adds missing messages. A customer
message reopens Pending or Solved; after Closed it opens a follow-up ticket (`follow_up_of`) and sends a new
`ticket.queued`. `workspace.deleted` / `member.deleted` keep ticket shells (number, dates, status, priority, SLA, CSAT
rating) and remove subjects, bodies, annotations, attachment metadata, context, requester name and email and the workspace
name (`redacted_at`); waiting outbound events for those tickets are cancelled.

## Support → chat events

| kind | data |
| --- | --- |
| `ticket.queued` | `{ ticket_key, queue, follow_up_of? }` |
| `ticket.assigned` | `{ ticket_key, status, reassigned, agent_ref, display_name }` (first name; `agent_ref: null` = back in the queue; the reassign reason never crosses) |
| `staff.message.created` | `{ ticket_key, message { id, body, occurred_at }, agent_ref, display_name, email }` |
| `ticket.status` | `{ ticket_key, status: open\|pending\|on_hold\|solved\|closed, agent_ref, display_name?, email? }` (`agent_ref: null` = the customer's own message or the system) |
| `csat.requested` | `{ ticket_key }` (after `ticket.status` solved) |
| `ticket.viewed` | `{ ticket_key, agent_ref, display_name, email }` (at most once per agent per ticket per 10 minutes; chat writes `support.viewed`) |
| `ping` | `{}` |

`email` is for chat's audit only and is never shown to members. Internal notes never cross.

## Stats (`POST /link/v1/stats`)

Request body `{}` (signed like an event). Response:

```json
{ "new_unassigned": 3, "open": 5, "pending": 2, "on_hold": 1, "breaching": 1, "solved_today": 4,
  "median_first_response_7d_min": 37, "csat_pct_30d": 92,
  "workspaces": [{ "account_id": "uuid", "open": 2, "breaching": 0 }], "generated_at": "ISO 8601" }
```

Counts only: no ticket text, subjects, requester or agent details. Medians and percentages are `null` with no data.
`solved_today` is the UTC day. Chat caches it for 60 s.

## Attachments

The bytes stay in chat's storage. The support app's `GET /api/cs/attachments/:id` (agent with MFA) asks
`files/url` for a 5-minute URL, fetches it server-side and streams the file to the agent with its own headers:
the stored MIME type (unknown types become `application/octet-stream`), `X-Content-Type-Options: nosniff`,
`Content-Security-Policy: default-src 'none'; sandbox`, images inline and everything else as a download. The storage
host never reaches the agent's browser. `files/url` must refuse an attachment of another workspace or conversation, and drafts.

## Settings

| Support app | Chat |
| --- | --- |
| `LINK_SECRET_IN`, `LINK_SECRET_IN_NEXT` (verify chat) | `SUPPORT_LINK_SECRET_OUT` (sign) |
| `LINK_SECRET_OUT` (sign) | `SUPPORT_LINK_SECRET_IN`, `SUPPORT_LINK_SECRET_IN_NEXT` (verify) |
| `CHAT_LINK_URL=https://app.bodhinoxconnect.in` | `SUPPORT_LINK_URL=https://support.bodhinoxconnect.in` |
| `LINK_ENABLED` (`false` pauses the link) | `SUPPORT_LINK_ENABLED` |
