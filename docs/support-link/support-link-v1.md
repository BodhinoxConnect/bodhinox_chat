# support-link/v1

The signed server-to-server link between **Bodhinox Chat** (`app.bodhinoxconnect.in`, repo `BodhinoxConnect/bodhinox_chat`) and the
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
| Chat → support | `POST https://support.bodhinoxconnect.in/link/v1/test-cases` | Looks up one Quality Hub test case id (read-only, below) |
| Chat → support | `POST https://support.bodhinoxconnect.in/link/v1/tickets` | Live ticket list for chat's platform console, paged (read-only, below) |
| Chat → support | `POST https://support.bodhinoxconnect.in/link/v1/team` | The support team with its load (read-only, below) |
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

Annotation location fields (optional and additive; a note without them stays valid). Every string is trimmed, single-line
and free of control characters. Both sides drop unknown keys, drop any value that fails its limit, pattern or enum, and
drop any value that looks like an email address or a phone number; a bad value never refuses the event.

```
location: {
  area:   string|null   // dotted area id, /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, <=80, e.g. "inbox.contact-sidebar.tags"
  crumbs: string[]      // <=8 items, each <=60, e.g. ["Bodhinox Connect","Inbox","Conversation","Contact sidebar","Tags","\"Add tag\" button"]
  files:  string[]      // <=5 repo paths, /^src\/[A-Za-z0-9_\-./\[\]()@]+$/, <=160 each, from the area registry
  route:  string        // route PATTERN, ids replaced: "/contacts/[id]", <=160
  query:  {[k]: string} // only allowlisted keys (tab, view, channel, filter, status, kind, section, step, mode), <=6, values <=40, no ids/emails/phones
  tab:    string|null   // active tab label (role=tab aria-selected) if not text-free, <=60
  dialog: string|null   // open dialog/sheet title (role=dialog aria-labelledby / heading), <=80, if not redacted
}
locator: {
  testid:   string|null // data-testid of the element or nearest ancestor within the area, <=80
  areaPath: string|null // CSS path from the area marker to the element (tag:nth-of-type), <=300
  role:     string|null // (same rules as element.role)
  name:     string|null // safe accessible name (same rules as element.label), <=80
}
page: {
  build:  string|null   // deployed commit sha (hex, 7..40)
  theme:  "light"|"dark"|null
  locale: string|null   // e.g. "en", <=10
  device: "phone"|"tablet"|"desktop"
  role:   string|null   // member role: owner|admin|agent|... <=20
}
errors: [               // <=10, last 5 minutes before the note was saved, oldest first
  { type: "console", at: ISO 8601, name: string<=60 (Error.name or "console.error"), source: string|null <=160 (file:line from the stack, path only, no query) }
  { type: "network", at: ISO 8601, method: GET|POST|PUT|PATCH|DELETE, route: string <=160 (PATTERN, ids replaced, no query), status: int 0..599 }
]
report: {
  kind:      "bug"|"idea"|"question"
  did:       string|null <=500   // "What were you doing?"
  expected:  string|null <=500   // "What did you expect?"
  happened:  string|null <=500   // "What happened instead?"
}
test_case: {
  id: string            // Quality Hub test case id, /^[A-Z]{2,5}-[A-Z0-9]{2,12}-\d{2,3}$/, e.g. "CON-PPL-01"
}                       // set by chat's SERVER after its own lookup (below), on bug notes only; never read from a browser
```

`test_case` is optional and additive. Chat may also store `title` and `module` beside `id` for its own display; the
support app keeps `{ id }` only and resolves everything else from its own guide content. A missing, malformed or
non-object `test_case` is dropped, never the event. When a ticket has no test case yet, the first note (of
`ticket.created`, or a later `message.created`) whose `test_case.id` exists in the guide sets the ticket's test case
(`cs_tickets.test_id`); it is never replaced and redaction keeps it (guide content, not customer content). An id the guide
does not know stays on the note and the ticket shows it as "not found in the Quality Hub".

Never sent: console message text, request or response bodies, query values beyond the allowlist, ids in routes (UUIDs
and numbers become `[id]`), emails or phone numbers anywhere. All 20 annotations of a message together stay within
96,000 bytes of JSON; the support app refuses a message over that (422 `invalid`). Nothing is read inside
`data-support-redact`, rows, lists, grids, tables, logs or conversation items.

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

## Test case lookup (`POST /link/v1/test-cases`)

Signed like an event (chat's `SUPPORT_LINK_SECRET_OUT`, verified with `LINK_SECRET_IN` / `LINK_SECRET_IN_NEXT`), with the
same order of checks: kill switch 503 `link_disabled`, body at most 256 KB (413 `too_large`), `kid` (401
`bad_signature`), `t` within ±300 s (401 `stale`: a captured request cannot be replayed after that), constant-time compare
(401 `bad_signature`). Then a rate limit of 300 requests a minute for the whole route, counted only for correctly
signed requests (429 `rate_limited`).

Request: exactly `{ "id": "CON-PPL-01" }`. Any other key, a missing or non-string id, or an id that fails the pattern:
422 `invalid`. Responses (200, `Cache-Control: no-store`):

```json
{ "found": true, "test_case": { "id": "CON-PPL-01", "module": { "id": "contacts", "title": "Contacts" },
  "area": { "id": "people", "title": "People table: header, search, columns, sorting and paging" },
  "title": "Table loads with columns, count and pager" } }
{ "found": false }
```

`area` is the test's section in the guide. Only those fields are returned: no steps, expected results, severity or any
ticket data (the support app builds the brief itself). An unknown id is a 200 `{ "found": false }`, so a 404 always means
a support app deployed without this endpoint. Logs carry the route and code only, never the id or body. The 17 module
ids (`quality_hub_modules`), the id pattern with valid and invalid examples (`test_case_ids`) and a signed request with
its answers (`test_case_lookup`) are in `docs/test-vectors.json`.

## Read endpoints for the platform console (`/link/v1/tickets`, `/link/v1/team`)

Both are signed like an event and checked in the same order as the test case lookup: kill switch 503 `link_disabled`,
body at most 256 KB (413 `too_large`), `kid` (401 `bad_signature`), `t` within ±300 s (401 `stale`), constant-time
compare (401 `bad_signature`), then a rate limit of 300 requests a minute per route, counted only for correctly signed
requests (429 `rate_limited`; the test case lookup, tickets and team each have their own count). Body that is not JSON,
or has a key not listed below: 422 `invalid`. Answers are 200 with `Cache-Control: no-store`. Read-only: nothing on
either route assigns, replies to or changes a ticket or a person. Logs carry the route and code only. Chat caches each
answer for 30 s and falls back to its own copy when the link is unreachable.

### Tickets (`POST /link/v1/tickets`)

Request: `{}` for the first page, then `{ "cursor": "<next_cursor>" }`. `cursor` is opaque (at most 200 characters, a
`null` cursor is the first page); a cursor this app did not issue is 422 `invalid`.

```json
{ "tickets": [{ "ticket_key": "CS-0042", "account_id": "uuid", "status": "open", "retest_state": "assigned",
    "priority": "normal", "queue": "Technical", "assignee_name": "Asha", "retester_name": "Ravi", "test_id": "CON-PPL-01",
    "created_at": "ISO 8601", "updated_at": "ISO 8601" }],
  "next_cursor": "opaque string or null" }
```

- Which tickets: every ticket that is not closed, and those closed in the last 30 days. Newest change first
  (`updated_at`, then the ticket number, both descending), 100 a page; `next_cursor` is `null` on the last page. A ticket
  that changes while chat pages moves to the front and may be missed on later pages: the next load shows it.
- `status`: `new|open|pending|on_hold|solved|closed`. `retest_state`: `assigned|failed|passed|null` (an open retest
  is `open` + `assigned`; a passed retest is `solved` + `passed`). `priority`: `low|normal|high|urgent`. `queue`: the
  queue name or `null`. `assignee_name` / `retester_name`: first names only, `null` when nobody. `test_id`: the Quality
  Hub test case or `null`.
- Never sent: the subject, any message text, tags, the requester (name, email, id), the conversation id, the page
  context, internal notes, the retest notes (`retest_note`, `retest_result_note`, staff-only) and CSAT comments.

### Team (`POST /link/v1/team`)

Request: exactly `{}`.

```json
{ "members": [{ "ref": "uuid", "name": "Asha Rao", "email": "staff email", "hub_role": "tester", "hub_status": "approved",
    "support_role": "agent", "tester": true, "active": true, "away": false, "mfa": true,
    "open": 2, "retest": 1, "solved_week": 5 }],
  "generated_at": "ISO 8601" }
```

- Every support team row, active or not, sorted by name, at most 500. `ref` is the same opaque id as `agent_ref` in
  support → chat events. `name` is the display name; `email` is the staff member's sign-in email, for console roles
  with the support permission only (chat must not show it to members).
- `hub_role`: `tester|admin` (Quality Hub role). `hub_status`: `pending|approved|rejected|disabled`. `support_role`:
  `agent|lead|admin`. `tester`: an agent with no queues (on the team to retest). `active`: the support row is on and the
  Quality Hub user is approved. `mfa`: two-step sign-in is set up.
- `open`: tickets assigned to them in `new|open|pending|on_hold`. `retest`: open tickets waiting for their retest.
  `solved_week`: tickets they solved in the last 7 days.
- Never sent: password hashes, MFA secrets or recovery codes, sessions, queues, sign-in times.

The signed requests, a cursor and its decoded keyset, the exact response keys, the keys that must never appear and
the invalid bodies are in `docs/test-vectors.json` (`tickets_list`, `team_list`).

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
