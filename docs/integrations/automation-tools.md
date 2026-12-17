# Automation tools: Zapier, Make, n8n and others

How Bodhinox Connect works with automation tools, for the owner (what is left to do), for customers (what works today)
and for the tools' own teams (the partner pack). The packages are in `integrations/`.

| Tool | What there is | State |
| --- | --- | --- |
| Zapier | `integrations/zapier`: 14 triggers, 6 actions, 1 search | Built and tested here; not published |
| Make | `integrations/make`: the same list, as sources for Make's editor | Draft; not yet run in Make |
| n8n | `integrations/n8n`: the community node `n8n-nodes-bodhinox-connect` | Built and tested here; not published |
| Pabbly Connect, viaSocket, Integrately, Zoho Flow | A webhook step and the API, see below | Works today |

## The page in Settings

**Settings > Integrations > Automation tools** shows the steps, the scopes to choose, the API address and one tile per
tool. It is hidden until `AUTOMATION_TOOLS_ENABLED=true` (exactly) on the web service. A tile gets an **Open** button when
its link is in `AUTOMATION_TOOL_LINKS`, one line of JSON:

```
AUTOMATION_TOOL_LINKS={"zapier":"https://zapier.com/apps/...","n8n":"https://www.npmjs.com/package/..."}
```

Keys: `zapier`, `make`, `n8n`, `pabbly`, `viasocket`, `integrately`, `zohoFlow`. Only `https://` links of at most 500
characters without a login in them count; anything else is ignored and the tile keeps saying "coming soon" (or, for the
last four, that it works with a webhook link). Use public pages only, never a private invitation link.

The switch hides the page and nothing else. The packages use the public API, which has its own key, scopes and plan check,
so they work with the switch off too.

## Owner's checklist

1. Developer accounts that belong to the company: Zapier, Make, npm and n8n's creator portal.
2. A demo workspace with a test number, an approved template, an active flow and sample contacts, for the reviewers.
3. A logo in the sizes each tool asks for.
4. Publish each package as its README says, and try every trigger and action against the demo workspace.
5. Decide on `WEBHOOK_CRM_EVENTS_ENABLED`: without it, the contact, tag, assignment, closing and deal triggers cannot be
   turned on. Switch it on before a review, or the reviewer sees an error.
6. Add each public link to `AUTOMATION_TOOL_LINKS`, then set `AUTOMATION_TOOLS_ENABLED=true`.

## Give the tool a key of its own

An admin creates it in **Settings > API keys** with only these scopes, and one key per tool, so one can be revoked alone:
`contacts:read`, `contacts:write`, `messages:send`, `webhooks:manage`, `templates:read`, `flows:read`. Leave out what is
not used: a tool that only receives events needs `webhooks:manage` alone.

## Never repeat a send

`POST /api/v1/messages` has no idempotency key. When its answer is lost (a timeout, a 5xx), the message may have gone out.
Leave automatic repeats off for send steps: Autoreplay in Zapier, Retry On Fail in n8n, automatic runs of incomplete
executions in Make. Look in the inbox before running such a step again. Starting a flow takes an `Idempotency-Key`, so
that can be repeated safely with the same key.

## Partner pack

For a tool that wants to build its own app. The full reference is [docs/public-api.md](../public-api.md).

- **Address:** `https://app.bodhinoxconnect.in/api/v1`. **Login:** `Authorization: Bearer <API key>`, nothing else.
- **Check a key:** `GET /me` answers `data.account.name` (use it to name the connection) and `data.key.scopes`.
- **Answers:** `{ "data": ... }`, or `{ "error": { "code", "message" } }`; the message can be shown to the user. Lists add
  `meta.next_cursor`; pass it back as `?cursor=` until it is `null` (`?limit=` up to 100).
- **Limit:** 120 requests a minute per key. Over it: 429 with `Retry-After` in seconds; nothing was done.
- **Subscribe:** `POST /webhooks` with `{ "url": "https://...", "events": ["order.paid"] }`. Keep `data.id` and
  `data.secret`; the secret is shown once. **Unsubscribe:** `DELETE /webhooks/{id}` (404: already gone), or answer a
  delivery with `410`.
- **Sample:** `GET /webhooks/samples/{event}` gives a made-up delivery under `data`.
- **Deliveries:** `{ id, event, occurred_at, account_id, channel?, data }`. Dedupe on `id`. Verify
  `X-Wacrm-Signature: t=<unix>,v1=<hex>`: HMAC-SHA256 of `<t>.<raw body>` with the secret, and refuse a `t` more than five
  minutes old. Answer 2xx quickly; redirects are not followed.
- **Triggers to offer:** `message.received`, `conversation.created`, `conversation.assigned`, `conversation.closed`,
  `contact.created`, `contact.tag_added`, `deal.created`, `order.created`, `order.paid`, `payment_link.paid`,
  `appointment.booked`, `flow.completed`, `form.submitted`, `broadcast.completed`. The conversation events and
  `flow.completed` also take `"channels": ["whatsapp", "instagram"]`; without it, WhatsApp only.
- **Dropdowns:** `GET /templates?status=APPROVED`, `GET /flows?status=active`, `GET /tags`.

| Action | Request |
| --- | --- |
| Send a text | `POST /messages` `{ "to": "+15550100000", "type": "text", "text": "Hello" }` (only within 24 hours of the contact's last message) |
| Send a template | `POST /messages` `{ "to": "+15550100000", "type": "template", "template": { "name": "order_update", "language": "en_US", "params": ["A1"] } }` |
| Create a contact | `POST /contacts` `{ "phone": "+15550100000", "name": "Asha", "email": "asha@example.com", "company": "Example Store" }`; 201 is new, 200 was already there and is unchanged |
| Update a contact | `PATCH /contacts/{id}` with the fields to change |
| Find a contact | `POST /contacts/lookup` `{ "phone": "+15550100000" }`; 404 when there is none |
| Add or remove tags | `POST` or `DELETE /contacts/{id}/tags` `{ "tags": ["VIP"] }` |
| Start a flow | `POST /contacts/{id}/flows` `{ "flow_id": "..." }`, with an `Idempotency-Key` header if you can give one |

`DELETE /contacts/{id}/tags` needs its JSON body. Zapier (`zapier-platform-core` 19.4.0), Make ("the request body when the
method is anything except GET") and n8n (`@n8n/backend-network` 2.6.4) all send one; a tool that cannot should say so to
Bodhinox before building this action.

For testing, ask Bodhinox for a test workspace and key. Never ask a customer for theirs.

## Today: Pabbly Connect, viaSocket, Integrately, Zoho Flow

The same two halves work in each. The names of the steps differ between tools and change; they were not checked against
each tool's documentation.

**An event in Bodhinox Connect starts something in the tool**

1. In the tool, start a workflow with its webhook trigger and copy the address it gives.
2. In Bodhinox Connect, open **Settings > API & webhooks > Add webhook**, paste the address and choose the events.
3. Make the event happen once (for example, send the number a message) and let the tool catch it, then map its fields.
   They are under `data`.

**Something in the tool does something in Bodhinox Connect**

1. Create a key as above.
2. Add the tool's step for an API or HTTP request: method and address from the table above, the headers
   `Authorization: Bearer <key>` and `Content-Type: application/json`, and the JSON body.
3. Switch automatic repeats off for a send.

| Tool | Receive with | Send with |
| --- | --- | --- |
| Pabbly Connect | Its webhook trigger | Its API step, with a Bearer token |
| viaSocket | Its webhook trigger | Its HTTP request step |
| Integrately | Its webhook trigger | Its API or webhook action |
| Zoho Flow | Its webhook trigger, JSON format | Its webhook action; store the key in a connection, not in the step, if it offers one |

A tool that can only post to an address, without a key or headers, can use an incoming webhook link instead
([Incoming webhook links](../public-api.md#incoming-webhook-links)), where the installation has them on.
