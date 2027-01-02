# Public API (`/api/v1`)

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

### Key expiry and renewal

Available when the server has `API_KEY_EXPIRY_ENABLED` on. A new key can
be given an expiry (30, 60, 90 or 180 days, 1 year, or none). Owners and
admins get an alert 7 days before a key expires. An expired key answers
`401` and cannot be renewed: create a new one.

**Settings → API keys → Renew** makes a new secret for the same key
(same id, scopes and limits), shown once. The **old secret keeps working
for 24 hours**, so you can swap it without downtime, and then stops. If
the key was due to expire sooner than that, the old secret stops on that
date.
Renewing again inside those 24 hours replaces only the newest secret; the
old one keeps its original end time. If a key leaked, **revoke** it
instead: that stops both secrets and every token at once.

### Short-lived tokens

`POST /api/v1/token` exchanges a key for a token that lasts **15
minutes**, for code that should not hold the key itself, such as a mobile
app. Call it from your own server and hand only the token on. Available
when `API_KEY_EXPIRY_ENABLED` is on (otherwise `404`).

```bash
curl -X POST https://your-crm.example.com/api/v1/token \
  -H "Authorization: Bearer wacrm_live_…" \
  -H "Content-Type: application/json" \
  -d '{ "scopes": ["contacts:read"] }'
```

```json
{
  "data": {
    "token": "wacrm_tok_…",
    "token_type": "Bearer",
    "expires_at": "2027-03-23T10:15:00.000Z",
    "expires_in": 900,
    "scopes": ["contacts:read"]
  }
}
```

- The body is optional (at most 2 KB). Without `scopes` the token gets all
  the key's scopes; a scope the key does not have is a `403`.
- Send the token like a key: `Authorization: Bearer wacrm_tok_…`.
- A token cannot be exchanged for another token (`401`).
- It dies with its key: revoking or expiring the key ends its tokens on
  the next request, and a scope removed from the key is gone from them too.
  It is never given a longer life than the secret that asked for it.
- One exception: when a second renewal replaces a secret, tokens already
  made with that secret work until their own end (15 minutes at most).
  Revoking the key ends them at once.
- Calls with a token count against the **key's** rate limit and follow the
  key's allowed IP addresses.
- **Browsers:** `/api/v1` sends no CORS headers, so a web page on another
  origin cannot call it yet, with a token or a key.

## Scopes

A key can do only what its scopes allow — independent of who created
it, except for the [account reports](#get-apiv1numbershealth). Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:send`    | Launch broadcast campaigns               |
| `webhooks:manage`    | Register and manage outbound webhooks    |
| `calls:read`         | Read WhatsApp calls and call permissions |
| `calls:write`        | Ask a contact for permission to call     |
| `templates:read`     | List template names and their status     |
| `flows:read`         | List flows and their status              |
| `lists:read`         | Read lists and segments                  |
| `lists:write`        | Add and remove list members              |
| `media:read`         | Download the files of messages           |
| `media:write`        | Upload files to send, and delete them    |
| `health:read`        | Read the quality and limit of numbers    |
| `charges:read`       | Read what WhatsApp messages cost         |
| `usage:read`         | Read the plan, its limits and AI credits |
| `deals:read`         | List pipelines and read their numbers    |

While calling is turned off for the installation, a new key cannot be given
`calls:read` or `calls:write`; keys that already have them keep them. The
same holds for the four `lists:` and `media:` scopes while the server has
`API_V1_EXTRAS_ENABLED` off; the routes that use them, and the bulk contact
update, then answer `404`. The scopes `health:read`, `charges:read`,
`usage:read` and `deals:read` and their routes need `API_V1_REPORTS_ENABLED`
in the same way. An existing key never gains a scope by itself:
create a new key to get one.

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Access levels

Settings offers these only with `API_KEY_ACCESS_LEVELS_ENABLED=true`. An
access level is a ceiling on top of the scopes, chosen when the key is
created and meant for AI assistants: a key never gets more than its scopes.
A key without a level, also every older key, is bound by its scopes alone.
Above its level a key gets `403 forbidden`. `GET /api/v1/me` shows the level
as `key.access_level`. Once a key has a level it always counts, also when the
switch is turned off.

| Route (with its scope) | Read only | Prepare | Send after confirmation |
|---|---|---|---|
| every `GET`, `POST /contacts/lookup`, `POST /token` | yes | yes | yes |
| `POST /messages/prepare`, `/conversations/{id}/messages/prepare`, `/broadcasts/prepare` | no | yes | yes |
| `POST /contacts`, `/contacts/bulk`, `PATCH /contacts/{id}`, `POST` and `DELETE /contacts/{id}/tags`, `POST /lists/{id}/contacts`, `POST /media`, `DELETE /media/{id}` (a changed contact, tag or list can start an automation or campaign that sends) | no | no | yes, without a confirmation |
| `POST`, `PATCH` and `DELETE /webhooks` (they decide where customer events go) | no | no | yes |
| `POST /messages`, `/conversations/{id}/messages`, `/broadcasts` | no | no | with a confirmation |
| `POST /broadcasts/{id}/recipients`, `/contacts/{id}/flows`, `/calls/permissions/request` (they send and have no preview) | no | no | no |

### Sending in two steps

1. `POST` the body of the send to the same path with `/prepare` at the end.
   Nothing is sent, no contact is created. The answer has a `preview`, a
   `confirmation` and `expires_at` (10 minutes).
2. Show the preview to a person. Then `POST` the same body, plus
   `"confirmation": "confirm_…"`, to the path without `/prepare`.

```json
{
  "data": {
    "preview": {
      "name": "July promo",
      "from_phone_number_id": "1234567890",
      "template": { "name": "promo_july", "language": "en_US", "category": "Marketing" },
      "example_text": "Hi Jane, …",
      "people": 2,
      "left_out": {
        "total": 1, "invalid_number": 1, "duplicate": 0, "opted_out_or_blocked": 0,
        "listed": [{ "to": "12345", "reason": "invalid_number" }]
      },
      "estimated_cost": { "currency": "INR", "amount_minor": 176, "people_without_price": 0 }
    },
    "confirmation": "confirm_…",
    "expires_at": "2027-01-01T10:10:00.000Z"
  }
}
```

`listed` holds at most 100 people; the counts hold all. `estimated_cost` is
the campaign page's estimate in minor units (176 = ₹1.76), `null` without a
price. The preview of a message has `to`, `from_phone_number_id`, `type`,
`text`, `media_url`, `filename`, `template`, `interactive`,
`reply_to_message_id` and `name`. `template` holds all that is sent with the
text: `header` (its text, or the `media_url` of the picture), `footer`,
`buttons` with their full links and codes, `cards` and `offer`; it is the same
for a campaign. The preview of a reply in a chat names the person (`to`) and
the sending number or Instagram account (`from`). The person's name and full
number are shown only to a key that also has the scope `contacts:read`; any
other key gets the first letter and the last 4 digits:
`{ "contact_id": "…", "name": "A.", "phone": "…3210" }`.

A confirmation works once, for this key and exactly this request. A repeated
call with it never sends a second time. Until `expires_at` it gets the first
answer; after that a repeat for a message or reply gets `confirmation_used`,
and one for a campaign that was started still gets the first answer.
Refusals (`409`):

- `confirmation_required`: this key needs the prepare step. Nothing was sent.
- `confirmation_invalid`: unknown, expired, of another key, or the request
  differs from the prepared one. An unknown one may have been used long ago:
  check whether it was sent before you prepare it again.
- `preview_changed`: the template, the sending number or the people are not
  those of the preview any more. Prepare it again.
- `confirmation_used`: already used, and the first answer is no longer given (it
  expired since, the contact was erased, or a person marked an unclear send as
  sent). The message may have
  been sent: check that before you prepare it again.
- `delivery_uncertain` (also `502`): the message may have been delivered or is
  being sent now. Check the conversation; do not prepare it again blindly. A
  repeat also gets this after a person marked the send as not sent in the app:
  it is then answered from the chat. A list or buttons with a picture, file or
  place before it can go out in part: when Meta refuses the rest, that is unclear
  too, as the first part arrived.

After any other error of the first call of a message send nothing was sent, and a
repeat before `expires_at` gets that same answer: prepare it again. `401`, `403`, `429` or `500` to a
repeat says nothing about the first call: repeat it with the same confirmation.
Used confirmations are kept for 30 days, unused ones for a day.

A key without a level may use the two steps too, while the switch is on; then
the confirmation counts in the same way. Otherwise `/prepare` is `404` for it.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key rate limit exceeded                      |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |

## Request ids and the request log

While the installation has `API_LOGS_ENABLED=true`, every response
carries an `X-Request-Id` header. It is always made by the server (one
you send is ignored); quote it when you ask for support.

With access levels on, each line also says in words what was asked for and how
it ended ("Send a message · Refused"). The log keeps only the status, so a
message send with `409` reads "Refused or unclear" and one with `500` or `502`
"Unclear": it may have been sent, check the conversation.

Admins then see the past 30 days of calls in **Settings → API keys**, at
most the newest 100,000 per workspace: time, key, method, route template
(`/api/v1/contacts/:id`, never the real id), status, duration and request
id. Request and response content, query strings, IP addresses and phone
numbers are not stored. A call with an unknown key gets the header but no
log entry, repeated `429` answers to one key are logged about once a
minute, and in a busy moment some calls may be left out of the log.

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

Some routes have a lower limit of their own per key, beside the 120:

| Route | Per minute | Also |
| ----- | ---------- | ---- |
| `POST /api/v1/contacts/bulk` | 10 | 5 unfinished bulk updates per workspace (`429 too_many_jobs`) |
| `POST /api/v1/media` | 30 | 3 uploads and downloads at once per key (`429 too_many_transfers`) |
| `GET /api/v1/messages/{id}/media` | 30 | the same 3 |
| `DELETE /api/v1/media/{id}` | 30 | see below |
| `GET /api/v1/segments/{id}` and its `/contacts` | 60 together | see below |

All keys together can move 10 files at once in one server process; above that
the answer is the same `429 too_many_transfers`. Both limits on files at once
count per process, so an installation with more web processes allows that many
times more.

Of `GET /api/v1/lists`, `GET /api/v1/lists/{id}/contacts`,
`GET /api/v1/segments/{id}`, `GET /api/v1/segments/{id}/contacts` and
`DELETE /api/v1/media/{id}` together, 2 calls of one account can run at once,
and 5 of all accounts, in one server process. Above that the answer is `429
too_many_at_once` with `Retry-After`. Make these calls one after the other.

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends.

`to` must start with `+` followed by the country code (`+14155550123`;
spaces, dashes and parentheses between the digits are fine). A number
without the `+` is rejected with `400 bad_request` even when it happens
to be the right digits: the API can't tell `14155550123` (US, with
country code) from `4155551212` (a US national number that Meta would
deliver to +41, Switzerland), so it doesn't guess.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url`, or the `media_id`
of an [uploaded file](#post-apiv1media) (and optional `filename`); `text`
doubles as the caption. `template` needs a
`template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `window_closed` (409 — a text, media or interactive message outside
the 24-hour customer service window, which opens only when the customer
writes; send an approved template instead; nothing is sent to Meta),
`meta_error` (502 — the request reached Meta and it rejected the
send; of a list or buttons with a picture, file or place before it, that first
part may have arrived), `template_malformed` (500), `send_uncertain` (409 — Meta's answer to
a marketing template was lost, so it may or may not have been sent; it is
listed under Needs review in the app and is never sent again by itself, so
check with the customer before sending again (no message is stored); only possible when optimised marketing
delivery is on for the number).

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

**Usernames.** While `CONTACT_TOOLS_ENABLED=true` on the installation, every
contact in the API and in the `contact.*` webhook events also has
`"wa_username": "jane.doe"` (the WhatsApp username, or `null`) and
`"instagram_usernames": ["jane_doe"]` (each once, the oldest first, or `[]`).
Both can only be read. `phone` is an empty string for a customer who has not
shared a number. `?search=` then also matches usernames, with or without a
leading `@`; a search that takes over 10 seconds answers `503 unavailable`.
Without the switch the two fields are missing.

**Archived contacts.** While `CONTACT_ARCHIVE_ENABLED=true` on the installation,
every contact in the API and in the `contact.*` webhook events also has
`"archived_at"` (a time, or `null`), which can only be read. `GET /api/v1/contacts`
and `GET /api/v1/contacts/{id}` still return archived contacts; the contacts of a
list or a segment do not, and campaigns made through the API count them as
rejected. A message from the customer brings the contact back. Archiving and
restoring send no webhook.

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164, leading `+`
and country code required — same rule as `POST /api/v1/messages`) is
required; `name`, `email`, `company`, and `tags` (an array of tag names,
created if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

Both also carry `custom_fields`, an object keyed by custom field name.
`PATCH` accepts the same object: a string sets a value, `null` clears it,
and a key may also be the field's id. An unknown or ambiguous key is a
`400` and nothing is written.

### `POST` / `DELETE /api/v1/contacts/{id}/tags`

Add or remove tags by name and keep the contact's other tags. Scope:
`contacts:write`. Body for both: `{ "tags": ["VIP", "Lead"] }`, 1 to 50
names of at most 100 characters, matched whatever the case.

- `POST` creates a missing tag. Each tag that is really added starts the
  tag's rules and flows and sends `contact.tag_added`, as in the app.
- `DELETE` ignores a name the contact does not carry.

Both answer `200` with the contact. `404` for a contact outside your
account; `400` for an unusable list, and then nothing is written.

### `POST /api/v1/contacts/bulk`

Change 1 to 500 contacts in one call. Scope: `contacts:write`. The changes
are made in the background: the answer comes at once with a job id.

```bash
curl -X POST https://your-crm.example.com/api/v1/contacts/bulk \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: crm-sync-0001" \
  -d '{ "contacts": [
        { "phone": "+14155550123", "company": "Acme", "add_tags": ["VIP"] },
        { "id": "3f0c9a52-6a0e-4c0e-9d53-1f2b7a9c4e10", "custom_fields": { "City": "Pune", "Plan": null } }
      ] }'
# → 202 { "data": { "job_id": "…", "status": "queued", "total": 2 } }
```

Each row has **either** `id` **or** `phone` (leading `+` and country code)
and at least one change:

| Field | Value |
| ----- | ----- |
| `name`, `company` | up to 200 characters, or `null` to clear |
| `email` | up to 320 characters, or `null` to clear |
| `custom_fields` | up to 50, by field name or id; a string of up to 1,000 characters, or `null` to clear |
| `add_tags`, `remove_tags` | 1 to 50 names of up to 100 characters each; a tag to add that does not exist is created. A call can name at most 100 different tags in `add_tags` |

Contacts are never created and a phone number never changes. **Consent
cannot be changed here:** `opted_in`, `opted_out` or any other unknown field
refuses the whole call.

| Status | `code` | When |
| ------ | ------ | ---- |
| 400 | `bad_request` | a malformed row, an unknown field, the same contact twice or over 100 different tags to add; the message says what is wrong and **nothing is changed** |
| 408 | `timeout` | the body took over 30 seconds to arrive |
| 409 | `idempotency_mismatch` | this `Idempotency-Key` was used with other rows |
| 413 | `too_large` | the body is over 2 MB |
| 429 | `rate_limited`, `too_many_jobs` | see [Rate limits](#rate-limits) |

Good to know:

- **Nothing else hears of these changes.** No automation or flow starts, no
  [webhook](#webhooks) is sent and a connected CRM is not updated, as with
  the app's own bulk actions. Use `PATCH /api/v1/contacts/{id}` where they
  should.
- **`Idempotency-Key`** (optional, 1 to 200 printable characters without
  spaces): the same key and rows answer the same job and change nothing
  again. That includes a job that failed, so use a **new key** to try again.
  After 7 days the job is deleted and the same key starts a new one.
- **Revoking the API key does not stop an update already accepted.**

### `GET /api/v1/contacts/bulk/{id}`

How a bulk update stands. Scope: `contacts:write`. Kept for 7 days, then
`404`, like another account's job.

```bash
curl https://your-crm.example.com/api/v1/contacts/bulk/JOB_ID \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "job_id": "…", "status": "done", "total": 2,
    "processed": 2, "updated": 1, "unchanged": 0,
    "errors": [{ "index": 1, "code": "not_found" }],
    "created_at": "…", "finished_at": "…"
  }
}
```

`status` is `queued`, `running`, `done` or `failed`. `done` can still have
`errors`: a row that cannot be saved is skipped whole and the others go on.
`index` is the row's place in your call, counted from 0. Codes: `not_found`
(no such contact), `unknown_custom_field`, `ambiguous_custom_field` (two
fields share the name; use the id), `invalid_custom_field_value` and
`not_saved` (the database refused the values).

A `failed` update stopped at `processed`: the rows before it are done, the
rest are not. Send those again with a new `Idempotency-Key`.

### `POST /api/v1/contacts/lookup`

Find a contact by phone number. Scope: `contacts:read`. Body:
`{ "phone": "+14155550123" }` (leading `+` and country code required). It
is a `POST` so the number stays out of URLs and access logs. Answers `200`
with the contact as `GET /api/v1/contacts/{id}` returns it, or `404` when
there is none. It never creates a contact.

### `GET /api/v1/tags` and `GET /api/v1/custom-fields`

The workspace's tags and contact custom fields. Scope: `contacts:read`.
[Paginated](#pagination), newest first. Archived tags are left out.

```jsonc
// tags
{ "id": "…", "name": "VIP", "color": "#3b82f6", "category": null, "created_at": "…" }
// custom-fields; options is null unless the field has choices
{ "id": "…", "name": "City", "type": "text", "options": null, "created_at": "…" }
```

### `GET /api/v1/flows`

The workspace's flows, without their steps. Scope: `flows:read`.
[Paginated](#pagination). Optional `?status=` (`draft`, `active` or
`paused`); only an active flow can be started. Archived flows are left out.

```json
{ "id": "…", "name": "Welcome", "status": "active", "channel_scope": "whatsapp", "trigger_type": "keyword", "created_at": "…", "updated_at": "…" }
```

### `GET /api/v1/templates`

The workspace's message templates: name, language, category and status,
never the text. Scope: `templates:read`. [Paginated](#pagination).
Optional `?status=`, for example `APPROVED` (the only ones that can be
sent). With several WhatsApp accounts the same name can appear twice.

```json
{ "id": "…", "name": "order_update", "language": "en_US", "category": "Utility", "status": "APPROVED", "created_at": "…" }
```

### `GET /api/v1/numbers`

The workspace's WhatsApp numbers. Scope: `messages:send` or
`messages:read`. [Paginated](#pagination). Never a token or Meta's ids.

```json
{ "id": "…", "display_phone_number": "15550100000", "display_name": "Example Store", "status": "connected", "is_default": true, "quality_rating": "GREEN", "created_at": "…" }
```

### `GET /api/v1/numbers/health`

How each WhatsApp number is doing. Scope: `health:read`. Needs
`API_V1_REPORTS_ENABLED`, like the next four; `404` without it. These are
the results of the last health check (`checked_at`; about every six hours).
Calling this route does not ask Meta again.

```json
{ "data": [{
  "id": "…", "display_name": "Example Store", "display_phone_number": "15550100000", "is_default": true,
  "status": "connected", "needs_reconnect": false, "quality_rating": "GREEN",
  "sending_limit": { "unlimited": false, "per_day": 10000 },
  "name_status": "APPROVED", "account_review_status": "APPROVED", "payment_method_status": "added",
  "checked_at": "…"
}] }
```

`quality_rating` is `GREEN`, `YELLOW`, `RED` or `UNKNOWN`. `sending_limit` is
`null` while Meta has not reported one.

### `GET /api/v1/charges`

What the workspace's WhatsApp messages cost at Meta, as on Analytics >
Spend. Scope: `charges:read`. Give `preset` (`7d`, `30d`, `90d`,
`this_month`, `last_month`, …) or `from` and `to` (`YYYY-MM-DD`). Of a
longer period only the last 366 days are read; `from` in the answer says so. Also `404` while the spend report is off for the installation.

```json
{ "data": {
  "from": "2026-12-01", "to": "2026-12-31", "approximate": true,
  "totals": [{ "currency": "INR", "charged_messages": 1200, "free_messages": 340, "amount": 981.4, "messages_without_amount": 0 }],
  "months": [{ "month": "2026-12", "complete": true, "currency": "INR", "…": "…" }],
  "countries": [{ "country": "IN", "…": "…" }],
  "categories": [{ "category": "marketing", "…": "…" }],
  "numbers": [{ "id": "…", "display_name": "Example Store", "…": "…" }],
  "incomplete": true, "no_amounts": false, "days_not_read_yet": 2, "days_never_read": 0, "newest_days_can_change": true,
  "incomplete_days": [], "numbers_incomplete_days": [], "numbers_days_not_read_yet": 0, "own_numbers_only": false,
  "last_read_at": "…"
} }
```

The amounts are Meta's approximate figures, never an invoice. Each currency is
its own line. `amount` is `null` when Meta sent none; `messages_without_amount`
counts messages that are missing in it. `incomplete` is `true` when the totals
miss days or amounts: say so wherever you show them. The fields after it say
why, as the notes on the screen do (`no_amounts`: a partner pays Meta, so there
are none; `own_numbers_only`: on some days only this workspace's own numbers
count). The `numbers_…` fields are only about the split by number. A number with `id` `null` holds what
could not be split by number. Meta reports no account balance, so there is none
here.

### `GET /api/v1/usage`

The workspace's plan, what it allows and what is used, and this month's AI
credits. Scope: `usage:read`. A limit of `null` is unlimited.

```json
{ "data": {
  "plan": { "id": "growth", "name": "Growth", "status": "active", "trial_ends_at": null, "current_period_end": "…", "cancel_at_period_end": false },
  "features": { "api_access": true }, "limits": { "ai_messages": 1500 }, "usage": { "ai_messages": 210 },
  "ai": {
    "period_start": "…", "resets_at": "…",
    "credits": { "used": 210, "plan": 1000, "packs": 500, "limit": 1500, "runs_out_at": null },
    "tokens": { "used": 81000, "limit": null, "runs_out_at": null },
    "by_feature": { "…": { "calls": 12, "tokens": 9000 } }
  }
} }
```

### `GET /api/v1/pipelines` and `GET /api/v1/pipelines/{id}`

The sales pipelines (`id`, `name`, `created_at`; [paginated](#pagination)),
and the numbers of one. Scope: `deals:read`. No deal or contact is listed.

```json
{ "data": {
  "id": "…", "name": "Sales",
  "open": { "count": 12, "totals": [{ "currency": "INR", "count": 12, "total": 240000 }] },
  "won": { "count": 5, "totals": [], "this_month": 2 },
  "lost": { "count": 3, "totals": [], "this_month": 1 },
  "win_rate": 63,
  "weighted_open": [{ "currency": "INR", "count": 12, "total": 96000 }],
  "stages": [{ "id": "…", "name": "New", "position": 0, "open_count": 7, "open_totals": [] }]
} }
```

**Whose key it is counts for these five routes.** `charges` and `usage` are
for owners and admins: they answer `403` when the person who created the key
is no longer one, or has left. The pipeline routes answer `403` when that
person's role gives no access to deals. `charges`, `usage` and
`pipelines/{id}` together allow 30 calls a minute per key, beside the key's own
limit.

### `POST /api/v1/contacts/{id}/flows`

Start an active flow for a contact. Scope: `messages:send` (the flow
sends messages). Body: `{ "flow_id": "<uuid>" }`. The flow runs on the
contact's most recent conversation on a channel the flow covers. The
start is queued before the `202`; the flow's own steps then apply every
channel rule (on Instagram the 24-hour window is checked before each
send, and a contact who unsubscribed from Instagram automation gets
nothing there). A flow that limits how often one person may enter it does
not start again for a contact before that time is over; the answer is still
`202`.

Optional `Idempotency-Key` header (1-200 printable characters): a
repeated request with the same key queues once. A key is used up for
good: sent again later, even after the flow has ended, it starts nothing
new, so use a new key for each start you want. Errors: `404` for a
contact or flow outside your account, `409 flow_not_active` (draft,
paused or archived), `409 no_conversation`, `409 idempotency_mismatch`
(the same key with another contact or flow).

```json
{ "data": { "status": "queued", "contact_id": "…", "flow_id": "…", "conversation_id": "…", "channel": "instagram" } }
```

### `GET /api/v1/lists`

The workspace's contact lists. Scope: `lists:read`.
[Paginated](#pagination), newest first.

```jsonc
{ "id": "…", "name": "Diwali event", "status": "ready", "contact_count": 214, "created_at": "…", "updated_at": "…" }
```

`status` is `ready`, `copying` (a segment is being frozen into the list) or
`failed` (that copy did not finish; delete the list in the app). The members
of a list that is not `ready` cannot be read or changed: `409
list_not_ready`.

This call and `GET /api/v1/lists/{id}/contacts` answer `503 timeout` when the
database needs over 10 seconds, and `429 too_many_at_once` above 2 calls at
once ([Rate limits](#rate-limits)). For the lists, a smaller `limit` helps.

### `GET /api/v1/lists/{id}/contacts`

The contacts of a list. Scopes: `lists:read` **and** `contacts:read`.
[Paginated](#pagination), newest contact first; each row is a contact as in
`GET /api/v1/contacts`. `404` for a list outside your account.

```bash
curl "https://your-crm.example.com/api/v1/lists/LIST_ID/contacts?limit=100" \
  -H "Authorization: Bearer wacrm_live_xxx"
```

### `POST /api/v1/lists/{id}/contacts`

Add and remove contacts. Scope: `lists:write`. Contact ids in `add`,
`remove` or both, at most 1,000 together.

```bash
curl -X POST https://your-crm.example.com/api/v1/lists/LIST_ID/contacts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "add": ["3f0c9a52-6a0e-4c0e-9d53-1f2b7a9c4e10"], "remove": ["8b1d7c34-2f5a-4e69-8a77-5c0e9d2b6f41"] }'
# → 200 { "data": { "added": 1, "removed": 0, "not_found": ["8b1d7c34-…"] } }
```

`added` and `removed` count what really changed: a contact already in the
list, or not in it, is not counted. `not_found` holds the ids that are not
contacts of your account; the others are still changed. The change is saved
before `not_found` is looked up, so after a `500` it may already be done:
send the same call again. A repeat changes
nothing, so an `Idempotency-Key` is not needed. `400` for an unusable body
(also the same id in `add` and `remove`), `413 too_large` for a body over
100 KB, `404` for a list outside your account. Lists themselves are created
and deleted in the app.

### `GET /api/v1/segments` and `GET /api/v1/segments/{id}`

The workspace's saved segments: filters that find their contacts anew every
time. Scope: `lists:read`. The list is [paginated](#pagination), newest
first; one segment also shows how many contacts match now (`total`) and how
many of them did not opt out and are not blocked (`sendable`). The filter
itself is not shown.

```bash
curl https://your-crm.example.com/api/v1/segments/SEGMENT_ID \
  -H "Authorization: Bearer wacrm_live_xxx"
# → { "data": { "id": "…", "name": "Lapsed buyers", "created_at": "…", "updated_at": "…", "total": 820, "sendable": 790 } }
```

### `GET /api/v1/segments/{id}/contacts`

The contacts that match a segment now. Scopes: `lists:read` **and**
`contacts:read`. Pages and rows as in `GET /api/v1/contacts`. A contact that
starts or stops matching while you read the pages may be in or out.

Errors of one segment and of its contacts:

| Status | `code` | When |
| ------ | ------ | ---- |
| 402 | `plan_limit` | the segment uses retargeting, which the plan does not include |
| 404 | `not_found` | no such segment in your account |
| 409 | `segment_unusable` | it names something that is gone, such as a deleted tag; edit it in the app |
| 409 | `list_not_ready` | it names a list that is still being copied, or whose copy failed |
| 429 | `rate_limited`, `too_many_at_once` | see [Rate limits](#rate-limits) |
| 503 | `timeout` | finding the contacts took over 10 seconds; try again in a moment, or use a narrower segment |

### `POST /api/v1/media`

Upload a file and send it by its id. Scope: `media:write`. Body:
`multipart/form-data` with one file in the field `file`. A web address is
not accepted.

```bash
curl -X POST https://your-crm.example.com/api/v1/media \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Idempotency-Key: invoice-0001" \
  -F "file=@invoice.pdf;type=application/pdf"
# → 201 { "data": { "id": "…", "content_type": "application/pdf", "size": 48213 } }

curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "document", "media_id": "MEDIA_ID", "text": "Your invoice" }'
```

| Kind | Types | At most |
| ---- | ----- | ------- |
| Pictures | JPEG, PNG, WebP, GIF | 5 MB |
| Documents | PDF, DOCX, XLSX | 16 MB |
| Video | MP4, WebM | 16 MB |
| Sound | MP3, M4A, AAC, OGG, WAV, WebM | 16 MB |

Not accepted: DOC, XLS, PPT, PPTX, text and CSV files, 3GP. These are the
types that can be stored; WhatsApp takes fewer of them for some message types,
see below.

| Status | `code` | When |
| ------ | ------ | ---- |
| 400 | `bad_request` | no file, more than one, or an empty one |
| 402 | `plan_limit` | the file does not fit in the plan's storage |
| 408 | `timeout` | the file took over 30 seconds to arrive |
| 409 | `idempotency_mismatch` | this `Idempotency-Key` was used with another file |
| 409 | `upload_in_progress` | the first upload with this key is still running; try again after `Retry-After` |
| 413 | `too_large` | over the size above |
| 415 | `unsupported_type`, `type_mismatch` | a type that is not accepted, or content that is not the type it claims |
| 429 | `rate_limited`, `too_many_transfers` | see [Rate limits](#rate-limits) |
| 503 | `unavailable` | storage did not answer; try again |

`Idempotency-Key` is optional: the same key and file answer the same id and
store nothing again. Files are compared by their content.

An uploaded file stays, and counts in the plan's storage, until you
[delete](#delete-apiv1mediaid) it. An upload that did not finish is removed
after a day.

**Sending with `media_id`:** instead of `media_url` in `POST
/api/v1/messages` (both together: `400`). It takes a file uploaded here or
one of the media library; anything else is `404`. The message `type` must be
one WhatsApp takes the file for, else `400` and nothing is sent:

| `type` | Files |
| ------ | ----- |
| `image` | JPEG, PNG |
| `video` | MP4 (3GP from the media library) |
| `audio` | MP3, M4A, AAC, OGG with Opus sound (AMR from the media library) |
| `document` | every file, so also WebP, GIF, WebM and WAV |

**The customer sees the name of the uploaded file** on a document, unless you
send `filename`. The 24-hour window and every other rule of a send stay the
same.

### `DELETE /api/v1/media/{id}`

Remove a file uploaded with `POST /api/v1/media`, by this or another key of
the account, and free its storage. Scope: `media:write`.

```bash
curl -X DELETE https://your-crm.example.com/api/v1/media/MEDIA_ID \
  -H "Authorization: Bearer wacrm_live_xxx"
# → 200 { "data": { "id": "…", "deleted": true } }
```

| Status | `code` | When |
| ------ | ------ | ---- |
| 404 | `not_found` | no such upload in your account; also a received file or one of the media library, which are not removed here |
| 409 | `media_in_use` | something still uses it: a message of the last 30 days, a template, a flow, a campaign and so on |
| 429 | `rate_limited`, `too_many_at_once` | see [Rate limits](#rate-limits) |

Older messages that carried the file then have no file any more. The same
`Idempotency-Key` stores the file again, with a new id.

### `GET /api/v1/messages/{id}/media`

The file of a message, sent or received, as a download. Scope:
`media:read`. The answer is the file itself, not JSON.

```bash
curl https://your-crm.example.com/api/v1/messages/MESSAGE_ID/media \
  -H "Authorization: Bearer wacrm_live_xxx" -OJ
```

| Status | `code` | When |
| ------ | ------ | ---- |
| 404 | `not_found` | no such message in your account, a deleted one, or one without a file |
| 410 | `media_expired` | WhatsApp or Instagram no longer has the file |
| 413 | `too_large` | the file is over 16 MB |
| 429 | `rate_limited`, `too_many_transfers` | see [Rate limits](#rate-limits) |
| 503 | `unavailable` | the file cannot be read right now; try again |

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

`channel` says where the chat is: `whatsapp`, `instagram`, `webchat` (website
chat) or `messenger` (Facebook Messenger), also on
`GET /api/v1/conversations/{id}`. Only `whatsapp` and `instagram` chats can be
answered through the API. A `webchat` or `messenger` contact may have no phone.

Only while `WEBHOOK_SOURCE_ENABLED=true` on the installation, each
conversation also has `source`, how the chat started: its first ad, its first
tracked link and the product its first message asked about. Same four keys as
in the [webhooks](#delivery-payload), also on `GET /api/v1/conversations/{id}`.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise).

Where deleted-message handling is turned on, each message also has
`deleted_by_customer_at` and `deleted_in_phone_app_at` (a time, or
`null`). A deleted message keeps its `content_type`, but its
`content_text` and `media_url` are `null`. When it was the newest message of
its conversation, the conversation's `last_message_text` is `null` until the
next message.

### `POST /api/v1/conversations/{id}/messages`

Send text to a conversation on its own channel, WhatsApp or Instagram.
Scope: `messages:send`. Body: `{ "text": "…" }`. Optional
`Idempotency-Key` header: a repeated request sends once and returns the
same result. `502 meta_error`: Meta refused the text, nothing was sent; a
repeat with the same key gets `409 meta_error`.
`delivery_uncertain` (`502`, then `409`): it may have been sent; check the
conversation, do not send it again with a new key. On Instagram, outside the 24-hour messaging window the
answer is `409 window_closed` and nothing is sent. `404` for a
conversation in another account. `POST /api/v1/messages` (by phone
number) is unchanged.

```json
{ "data": { "message_id": "…", "provider_message_id": "…", "conversation_id": "…", "channel": "whatsapp" } }
```

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast, its recipient rows and its send job
are committed together before the `202`, and the sends fan out in the
background worker — poll `GET /api/v1/broadcasts/{id}` for progress. A
failed request leaves no broadcast behind.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ]
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Invalid phone numbers — including any without a leading `+` and country
code — and contacts who opted out (for example by replying STOP) or are
blocked are dropped and counted as `rejected`; if none remain the request
fails with `400 bad_request`. Response (202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0
  }
}
```

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:send`. `status` moves
`sending` → `sent`; `delivered_count` / `read_count` keep climbing as
Meta delivery webhooks arrive. `404` for another account's broadcast.
`channel` is `whatsapp`, `instagram` or `sms`; an SMS campaign has an empty
`template_name`, and its `read_count` stays 0. `replied_count` counts for
WhatsApp campaigns only.

### `GET /api/v1/calls`

List WhatsApp calls, newest first. Scope: `calls:read`. Paginated (see
below). Optional filters: `direction` (`inbound` or `outbound`),
`status` (`ringing`, `dialing`, `accepted`, `completed`, `missed`,
`rejected`, `failed`, `unknown`), `contact_id`, `conversation_id`, and
`from` / `to` (ISO 8601, on `started_at`). An unusable filter is a `400`.

```json
{ "data": [ { "id": "…", "direction": "inbound", "status": "completed", "number_id": "…",
  "contact_id": "…", "conversation_id": "…", "answered_by_user_id": "…",
  "started_at": "2026-12-16T10:00:00.000Z", "answered_at": "2026-12-16T10:00:06.000Z",
  "ended_at": "2026-12-16T10:02:06.000Z", "duration_seconds": 120, "has_recording": false } ],
  "meta": { "next_cursor": null } }
```

`answered_by_user_id` is the member who answered or placed the call. It stays the same when
a teammate joins the call or it is handed over to them; a call sent to a teammate
while ringing shows whoever answered.

Items never carry a phone number: use `contact_id` with
`GET /api/v1/contacts/{id}`. `has_recording` says a recording can be
played in the app; the audio is not available through an API key. There
is no endpoint that starts, answers or ends a call.

All `/api/v1/calls` endpoints answer `404` while calling is not turned on
for the installation.

### `GET /api/v1/calls/{id}`

Read one call, the same item. Scope: `calls:read`. `404` if it belongs
to another account.

### `GET /api/v1/calls/permissions`

List who may be called on which number, latest change first. Scope:
`calls:read`. Paginated. Optional filters: `contact_id`, `status`
(`none`, `pending`, `granted`, `declined`, `expired`).

```json
{ "data": [ { "id": "…", "contact_id": "…", "number_id": "…", "status": "granted", "is_permanent": false,
  "expires_at": "2026-12-23T10:00:00.000Z", "last_request_at": "…", "last_reply_at": "…", "updated_at": "…" } ],
  "meta": { "next_cursor": null } }
```

### `POST /api/v1/calls/permissions/request`

Ask the contact of a WhatsApp conversation for permission to call.
Scope: `calls:write`. Body: `{ "conversation_id": "…", "body": "…" }`;
`body` (optional, up to 1024 characters) is the text shown with the
request while the 24-hour window is open. Outside the window the
number's approved permission template is sent instead.

The `Idempotency-Key` header is **required** (`400
idempotency_key_required` without it). A repeated request answers with
the first outcome, a refusal included, and the customer is asked once;
to try again later, send a new key.

```json
{ "data": { "event_id": "…", "message_id": "…", "conversation_id": "…", "via": "freeform" } }
```

Refusals: `404 not_found`; `409 calling_off`, `contact_blocked`,
`contact_opted_out`, `already_granted`, `limit_24h` (one request in 24
hours), `limit_7d` (two in 7 days) or `window_closed`; `400 no_address`;
`403 demo_workspace`, `workspace_manual_blocked` or `workspace_blocked`;
`422 refused` (WhatsApp refused it); `409 idempotency_mismatch` (the key
was used for another request); and `delivery_uncertain` (`502`, then
`409` on a repeat): the contact may have been asked, so check the
conversation. It is never sent again automatically. `503 not_sent` means
the request failed on our side before WhatsApp was asked: the contact was
not asked, and the same key can be tried again.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account.

### Events

| Event                     | Fires when                                                   |
| ------------------------- | ------------------------------------------------------------ |
| `message.received`        | An inbound message arrives from a contact                    |
| `message.status_updated`  | A message you sent changed delivery status                   |
| `conversation.created`    | A new conversation is opened for a contact                   |
| `broadcast.completed`     | A broadcast has no recipient left pending (`sent`/`failed`)  |
| `template.status_updated` | Meta approved, rejected or paused a message template        |
| `flow.completed`          | A chatbot flow run finished, with the answers it collected   |
| `call.ringing`            | A WhatsApp call started: an inbound call rings, or a call you placed is dialing (see `direction`) |
| `call.answered`           | A WhatsApp call was answered                                 |
| `call.ended`              | A WhatsApp call ended, was declined or failed (see `status`) |
| `call.missed`             | A WhatsApp call was missed (no `call.ended` follows)         |
| `call.permission_updated` | A contact's permission to be called changed                  |
| `call.recording_ready`    | The recording of a call can be played in the app             |
| `call.transcript_ready`   | The text of a recorded call can be read in the app           |
| `contact.created`         | A contact was created                                        |
| `contact.updated`         | A contact's name, phone, email or company changed            |
| `contact.tag_added`       | A tag was added to a contact                                 |
| `contact.tag_removed`     | A tag was removed from a contact                             |
| `conversation.assigned`   | A conversation was assigned to a team member                 |
| `conversation.closed`     | A conversation was closed                                    |
| `deal.created`            | A deal was created                                           |
| `ticket.created`          | A customer ticket was created (ids only, never its text)     |
| `ticket.status_changed`   | A customer ticket changed status (ids only, never its text)  |
| `instagram.comment_received` | A comment was left on one of your Instagram posts or ads  |
| `payment.failed` | A payment on a payment link failed and the link is still unpaid ten minutes later, with no other attempt under way (at most once per link) |
| `refund.completed` | A refund to a customer was completed (one event for each partial refund, with its own `amount_minor`; not for a refund given as store credit) |

The `call.*` events need calling to be turned on for the installation,
and go to endpoints that receive WhatsApp events. While calling is off,
creating an endpoint with a `call.*` event, or adding one to an existing
endpoint, is refused with `400`; events an endpoint already has are kept. Each of the first four
is sent at most once per call. `call.answered` can be missing when
WhatsApp reports out of order: `answered_at` on `call.ended` tells.
`status: "unknown"` on `call.ended` means the call is closed but its
outcome was not confirmed; if WhatsApp reports the result later, no second
`call.ended` is sent, so read the final status and duration from
`GET /api/v1/calls/{id}`. A temporary permission that runs out sends no
event; `expires_at` carries the time.

The seven events before the ticket ones (contacts, tags, assignment, closing, new deals)
need `WEBHOOK_CRM_EVENTS_ENABLED=true` on the installation; without it,
subscribing to one answers `400`. Good to know:

- `contact.updated` is sent at most once per contact every 10 seconds,
  with the contact as it is when the 10 seconds end. Several changes
  within 10 seconds can send a second event for the next 10 seconds with
  the same contact data. Changes to usernames, custom
  fields, tags, city, owner or opt-out do not send it.
- Contact imports, bulk actions, contacts uploaded with a campaign and
  contact merges send none of these events, and neither does bulk
  assigning or closing several conversations at once.
- Other automatic work sends one event per contact or conversation, so
  expect bursts: conversations closed by the idle auto-resolve setting,
  contacts from Meta lead forms or a connected store, and rules or flows
  that run for many contacts.
- Contacts from every channel send `contact.*` events, also those from
  Instagram or website chat, whatever channels the endpoint opted into.
- Deleting a whole tag or a whole contact sends no `contact.tag_removed`.
- Nothing is sent when the contact, conversation or deal is deleted
  before the event goes out.

The `ticket.*` events need `CUSTOMER_TICKETS_ENABLED=true` on the
installation; without it, creating an endpoint with one, or adding one to an
existing endpoint, is refused with `400`, and events an endpoint already has
are kept. One event is sent per new ticket and per status change. They never
carry the subject, the description or a field value; tickets have no public
API. `status` and `previous_status` describe the change itself, the other
fields the ticket when the event is sent.

`payment.failed` and `refund.completed` need `PAYMENT_EVENT_TRIGGERS_ENABLED=true` on the
installation, in the same way as the next one.

`instagram.comment_received` needs `WEBHOOK_SOURCE_ENABLED=true` on the
installation; without it, creating an endpoint with it, or adding it to an
existing endpoint, is refused with `400`, and an endpoint that already has it
keeps it. The endpoint must also list `instagram` in `channels`. It carries the
comment's text. It is sent once per new comment, also one that Bodhinox hides
automatically, and not for your own comments. On an account connected through
Facebook, Bodhinox tells your own comments apart by username: a comment that
arrives without one is not sent, and nothing is sent while the account's own
username is not known yet. After you rename the Instagram account, your own
comments can be sent until Bodhinox reads the new name (its daily check), so an
automatic reply must not answer its own replies.

### Channels

An endpoint receives message and conversation events only of the channels in
its `channels`: `whatsapp` (the default), `instagram`, and, where the
installation has them on, `webchat` and `messenger` (Facebook Messenger; adding
it elsewhere is refused with `400`). A Messenger `message.received` has
`channel: "messenger"`, `conversation_id`, `contact_id`, `messenger_message_id`,
`content_type` and `content_text`.

### Managing endpoints

Admins can add, pause and delete endpoints in **Settings → API &
webhooks**. Through the API, all under scope `webhooks:manage`:

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://`. **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, `channels`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.
- `GET /api/v1/webhooks/samples/{event}`: an example delivery of that event under `data`, with fixed fake values and your account id. Nothing is sent. `404` for an unknown event, and for the contact, tag, assignment, closing, new-deal, ticket and Instagram comment events while they cannot be subscribed to.

**Channels.** Each endpoint lists the channels whose events it receives:
`"channels": ["whatsapp"]` (the default, and the value of every endpoint
created before Instagram), `["instagram"]`, or both. Conversation events
(`message.received`, `message.status_updated`, `conversation.created`,
`flow.completed`, `conversation.assigned`, `conversation.closed`) go only to endpoints that opted into the conversation's
channel, so an existing endpoint never receives an Instagram event.
`broadcast.completed` and `template.status_updated` are WhatsApp events;
`instagram.comment_received` is an Instagram event.
Order, payment-link, appointment, `contact.*`, `ticket.*` and `deal.created` events are workspace events and go to
every subscribed endpoint.
In an appointment event `source` is `staff`, `public`, `flow`, `calendly` or `zoho_bookings` (the last two: made in that
booking app; Bodhinox cannot reschedule them).

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "channel": "whatsapp",
  "data": { /* per-event, see below */ }
}
```

`channel` (`whatsapp` or `instagram`) is present on channel events and
absent on workspace events.

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "content_text": "Hi 👋" }
// message.received on Instagram: Instagram ids, never a phone number or WhatsApp id
{ "conversation_id": "…", "contact_id": "…", "channel": "instagram", "instagram_message_id": "aWdf…", "content_type": "text", "content_text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// conversation.created on Instagram
{ "conversation_id": "…", "contact_id": "…", "channel": "instagram" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
// broadcast.completed (fires again if a resume or retry pass finishes it again)
{ "broadcast_id": "…", "name": "July promo", "status": "sent", "total_recipients": 2,
  "sent": 2, "delivered": 2, "read": 1, "replied": 0, "failed": 0 }
// template.status_updated: rejection_reason is Meta's code for REJECTED, "ARCHIVED" or "DELETED" for a template Meta archived or
// that was deleted at Meta (status DISABLED), otherwise null. A Meta status Bodhinox does not know sends no event.
{ "template_id": "…", "name": "promo_july", "language": "en_US", "status": "REJECTED", "rejection_reason": "…" }
// flow.completed — vars holds the answers the flow collected, never a one-time discount code the flow made
{ "flow_run_id": "…", "flow_id": "…", "contact_id": "…", "conversation_id": "…",
  "vars": { "name": "Alice" }, "end_reason": "end_node" }
// call.ringing, call.answered, call.ended, call.missed: ids only, never a phone number
{ "call_id": "…", "direction": "inbound", "status": "completed", "number_id": "…", "contact_id": "…", "conversation_id": "…",
  "answered_by_user_id": "…", "started_at": "…", "answered_at": "…", "ended_at": "…", "duration_seconds": 120, "occurred_at": "…" }
// call.permission_updated: source (user_action, automatic or sync) says where a granted or declined status came from; null for any other status
{ "permission_id": "…", "number_id": "…", "contact_id": "…", "status": "granted", "is_permanent": false,
  "expires_at": "…", "source": "user_action", "occurred_at": "…" }
// call.recording_ready: never a link to the audio
{ "call_id": "…", "recording_id": "…", "contact_id": "…", "duration_seconds": 118, "partial": false, "occurred_at": "…" }
// call.transcript_ready: never the text; language is null when the provider does not name one
{ "call_id": "…", "recording_id": "…", "contact_id": "…", "duration_seconds": 118, "language": "en", "occurred_at": "…" }
// contact.created, contact.updated: the contact as GET /api/v1/contacts returns it, with wa_username, instagram_usernames and archived_at while they are on
{ "contact_id": "…", "contact": { "id": "…", "phone": "919800000001", "name": "Asha", "email": null, "company": null,
  "avatar_url": null, "tags": [{ "id": "…", "name": "VIP", "color": "#3b82f6" }], "created_at": "…", "updated_at": "…" } }
// contact.tag_added, contact.tag_removed: tag.name is null when the tag no longer exists
{ "contact_id": "…", "tag": { "id": "…", "name": "VIP" }, "contact": { /* as above */ } }
// conversation.assigned
{ "conversation_id": "…", "contact_id": "…", "assigned_to_user_id": "…", "status": "open" }
// conversation.closed
{ "conversation_id": "…", "contact_id": "…", "assigned_to_user_id": "…", "closed_at": "…" }
// deal.created
{ "deal_id": "…", "pipeline_id": "…", "stage_id": "…", "stage_name": "New", "contact_id": "…", "conversation_id": null,
  "title": "Website order", "value": 1200.5, "currency": "INR", "status": "open", "assigned_to_user_id": null, "created_at": "…" }
// ticket.created, ticket.status_changed (only the second has previous_status)
{ "ticket_id": "…", "number": 12, "status": "solved", "previous_status": "open", "priority": "high", "contact_id": "…",
  "conversation_id": "…", "assigned_to_user_id": "…", "team_id": null, "due_at": null, "created_at": "…", "solved_at": "…" }
// instagram.comment_received: post_id, parent_comment_id, from_instagram_user_id and ad_id can be null
{ "comment_id": "1790…", "post_id": "1790…", "parent_comment_id": null, "instagram_account_id": "…", "from_instagram_user_id": "1784…",
  "live": false, "ad_id": null, "text": "How much is this?" }
```

**Where it came from.** Only while `WEBHOOK_SOURCE_ENABLED=true` on the
installation, `data` of `message.received` and `conversation.created` ends
with `source`:

```json
{ "source": { "ad_id": "1202…", "ad_name": "Diwali offer", "product_id": "SKU-1", "chat_link_id": "…" } }
```

All four keys are always present; what is not known is `null`. `ad_id` is
Meta's ad id (a boosted post has none), `ad_name` the ad's name or else its
headline, `product_id` the product's id in your own catalogue, and
`chat_link_id` your tracked chat link. They describe that one message, and
exist on WhatsApp only: Instagram and website chat send four nulls.

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Each delivery is queued as a background job with a short timeout, and
**redirects are not followed**. A `flow.completed` event is
best-effort: if it cannot be queued, the flow itself is not affected. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. A failed delivery is retried with
backoff (10 attempts over about 15 hours). Each failed attempt
increments `failure_count` and any success resets it. The endpoint is
auto-disabled (`is_active: false`, with `disabled_at` and
`disabled_reason: "sustained_failure"`) only after at least 15 failed
attempts in a row spanning 24 hours; workspace owners and admins are
notified (in-app, or by email digest if they opt in) and see a delivery log in Settings. Re-enable it with
`PATCH` (which resets the counter and clears the reason). Events that
exhaust their retries are not replayed automatically, so reconcile with the read
endpoints when it matters.

**Sending a failed event again.** While the installation has
`API_LOGS_ENABLED=true`, the payload of a delivery whose last attempt
failed is kept, encrypted, for 7 days (the newest 200 per endpoint,
payloads up to 256,000 characters). So is one still being retried when a
day of failures switches its endpoint off. An admin can press **Resend** on it
in the endpoint's delivery log. The receiver gets the same body with the
same `id` and a fresh signature, so keep deduping on `id`; it is tried up
to 5 times over about 26 minutes. One click queues one delivery, and the
endpoint must be switched on. A stored payload is never shown or
downloadable, and erasing any contact removes all of the workspace's
stored payloads. Settings also shows how many recent deliveries got
through (from the same log: newest 100 attempts, 30 days); one that is
still being retried counts as not delivered.

**Unsubscribing with 410.** An endpoint that answers `410 Gone` is
switched off at once, after that one attempt: `is_active: false` with
`disabled_reason: "receiver_gone"`. The delivery is not retried, events
still waiting for it are dropped, and owners and admins are notified. No
other status does this, and a 410 from a `url` you replaced during that
request does not either. Re-enable it the same way.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Incoming webhook links

For tools that can send a webhook but cannot call the API with a key (form tools, Zapier, Pabbly, Make, n8n).
An admin makes a link in **Settings > Integrations > Incoming webhook links**; its address is shown once and is the
only credential. Needs `INCOMING_HOOKS_ENABLED=true` on the installation; without it, every address answers 404.

```bash
curl -X POST "https://<your-host>/api/hooks/in/bhk_..." \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: lead-1042" \
  -d '{"lead":{"phone":"+919876543210","name":"Asha"},"whatsapp_opt_in":"yes"}'
```

The body is a JSON object or an HTML form body (`application/x-www-form-urlencoded`), at most 64 KB. The link's
settings name the field for each value with dots between levels (`lead.phone`, `items.0.name`). A phone number is
required: with `+` and country code, or without one when the link has a default country code.

| Status | Meaning |
| --- | --- |
| 202 | Accepted: `{"received":true,"id":"..."}`. The work runs a moment later; its result is in the link's log. A repeat answers `{"received":true,"duplicate":true}`. |
| 400 | `invalid_body` (not a JSON object) or `invalid_idempotency_key` |
| 404 | Unknown or turned-off link |
| 413 | Body over 64 KB |
| 415 | Another content type |
| 422 | `phone_missing`: no usable phone number in the mapped field |
| 429 | Over 300 posts a minute, or over the link's hourly limit; see `Retry-After` |
| 503 | Not stored; post again |

**Repeats.** Posts with the same `Idempotency-Key`, or the same value in the link's duplicate-check field, count once
for as long as the receipt is kept (30 days). Without either, every post counts, so set one if your tool retries. A
post that ended as failed or skipped in the link's log before any message was tried (a deleted template, a
disconnected number, a full plan) can be posted again with the same key once that is fixed: it is taken again and
answers with its `id`. Once a message was tried, also when WhatsApp refused it, a repeat does nothing.

**Consent.** A marketing template is sent only when the mapped consent field says yes or the contact opted in before.
A yes adds an opt-in; it never undoes an opt-out, and nothing is sent to a contact who opted out or is blocked.

**What is kept.** The posted body is never stored. The mapped values are kept until the post is handled (up to 7 days
when a send needs review, so **Send again** works for 7 days only); the log keeps the status, reason, time and contact for 30 days, longer only while a send still needs review.

**Keep the address secret.** Anyone who has it can post. If it leaks, make a new address: the old one stops at once.

In Zapier, Pabbly, Make or n8n use the step that sends a POST request to a URL, with JSON or form data (the steps'
names differ between tools and were not checked against their documentation).

## Building an automation-tool integration

What a Zapier, Make or n8n style app needs, in order:

1. **Check the key** with `GET /api/v1/me`. Ask for a key with only the
   scopes your actions use.
2. **Fill the dropdowns** from `/tags`, `/custom-fields`,
   `/flows?status=active`, `/templates?status=APPROVED` and `/numbers`.
   Follow `meta.next_cursor` until it is `null`.
3. **Subscribe** when a user turns a trigger on: `POST /api/v1/webhooks`
   with your URL and one event. Keep the `id` and the `secret`.
4. **Show a sample** while the user sets the trigger up:
   `GET /api/v1/webhooks/samples/{event}` (the delivery is under `data`).
5. **Verify** each delivery's signature and dedupe on its `id`.
6. **Unsubscribe** with `DELETE /api/v1/webhooks/{id}`. If your side has
   already forgotten the subscription, answer `410` and it is switched off.
7. **Find before you write:** `POST /contacts/lookup`, then
   `POST /contacts/{id}/tags`, `PATCH /contacts/{id}` or
   `POST /contacts/{id}/flows` (send an `Idempotency-Key` there).

## Ready-made apps

Packages for Zapier, Make and n8n that do all of the above are in `integrations/`; they are not published yet. Their
state, a partner pack for other tools and guides for Pabbly Connect, viaSocket, Integrately and Zoho Flow are in
[docs/integrations/automation-tools.md](integrations/automation-tools.md).

## Roadmap

Deals and pipelines, and creating tags, custom fields, lists, segments,
templates or flows, are not in the public API and not scheduled.
