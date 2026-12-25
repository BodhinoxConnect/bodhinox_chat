# Integration packages

Self-contained packages that run outside the app. Three connect Bodhinox Connect to automation tools: they run on Zapier, Make and n8n, not
in the app: they are not part of its build, its lint or its Docker images, and they call the public API
(`docs/public-api.md`) with the customer's own API key. The fourth is the WordPress plugin for WooCommerce stores. No package
holds a key or any other secret; once installed, the plugin keeps the store's own webhook secret in that store's database.

| Folder | What it is | Test |
| --- | --- | --- |
| `zapier/` | A Zapier integration (JavaScript, Node 22) | `npm ci`, `npm test`, `npm run validate` |
| `make/` | Draft sources to paste into the Make app editor (JSON) | `npm test` |
| `n8n/` | An n8n community node with a trigger (TypeScript) | `npm ci`, `npm test` |
| `wordpress/` | The WordPress plugin for WooCommerce (PHP): order webhooks, WhatsApp box, abandoned carts | `php -l`; the checklist in its README |

`.github/workflows/integrations.yml` runs these when something here changes. Nothing is published from this repository;
each README says what the owner does. The owner's checklist is in `docs/integrations/automation-tools.md`.

## The shared operation list

`operations.json` is the one list all three automation packages must match; their tests compare against it, and
`src/lib/integrations/automation-tools/packages.test.ts` checks it against the app's events, routes and scopes. To add an
operation, add it there first.

| Action | Call | Scope |
| --- | --- | --- |
| Send WhatsApp Message | `POST /messages` | `messages:send` |
| Send WhatsApp Template Message | `POST /messages` | `messages:send` |
| Create or Update Contact | `POST /contacts`, then `PATCH /contacts/{id}` when it was already there | `contacts:write` |
| Add Tags to Contact | `POST /contacts/{id}/tags` | `contacts:write` |
| Remove Tags From Contact | `DELETE /contacts/{id}/tags` with a JSON body | `contacts:write` |
| Start Flow for Contact | `POST /contacts/{id}/flows` | `messages:send` |
| Find Contact by Phone | `POST /contacts/lookup` | `contacts:read` |

Triggers (one webhook subscription each, `webhooks:manage`): `message.received`, `conversation.created`,
`conversation.assigned`, `conversation.closed`, `contact.created`, `contact.tag_added`, `deal.created`, `order.created`,
`order.paid`, `payment_link.paid`, `appointment.booked`, `flow.completed`, `form.submitted`, `broadcast.completed`. The
conversation ones and `flow.completed` can also listen to Instagram.

**Rule for every package: never repeat a send.** `POST /messages` has no idempotency key, so a send whose answer was lost
may have gone out.
