# Use WhatsApp from your CRM (v2.1-k)

Two things work from inside HubSpot, Zoho CRM, Salesforce and LeadSquared: **open the person's chat** in Bodhinox from their record, and
**send a WhatsApp template** from a CRM workflow through the public API. Nothing here runs inside the CRM's own pages: there is no CRM card,
widget or Lightning component, and Bodhinox cannot be shown in a frame (the app refuses to be embedded).

## Open the chat from a record

The link is `https://app.bodhinoxconnect.in/inbox/open?phone=<number>`. The number may carry `+`, spaces and dashes; only its 8 to 15
digits are used, and it must include the country code.

- The person clicking must be signed in to Bodhinox (a signed-out click goes to sign-in and comes back with the number).
- It opens that member's latest chat with **exactly** that number. A number written without its country code, or with a trunk zero, finds
  nothing: the link never guesses, so it never opens somebody else's chat.
- When there is no chat, or the member may not see it (inbox visibility or per-number access), New message opens with the number in the
  search and "No chat yet with this number". Both cases look the same, so the link does not tell anybody whether a number is known. New
  message matches a whole number exactly against the workspace's contacts (as well as names), so a saved contact is listed and the member
  can start the chat from there; a number with no contact yet lists nobody. The number travels on from the link in the browser tab only
  (`/inbox?compose=1`), never in a second URL.

### Let Bodhinox write the link (per connection, off by default)

In **Settings > Integrations > <CRM> > Choose fields**, pick a text field under **Chat link field**. From then on, every contact Bodhinox
links to a CRM record (found or created) gets the link written into that field once. Records linked before the field was picked are not
changed (there is no backfill), and a contact later linked to a different CRM record does not get the link again on the new record: the
write is once per contact and connection. A contact whose number is not a full international number (for example with a trunk zero) gets no
link, because the link could never open its chat. Make a dedicated field (for example "Bodhinox chat", type URL or single-line text): whatever it held is replaced. Choose **None** to
stop. The write is logged like a contact (kind "Chat link"); an unclear outcome waits under Needs review and is never repeated by itself.

### Or build the link in the CRM, with no write from us

- **Salesforce:** a formula field of type Text: `HYPERLINK("https://app.bodhinoxconnect.in/inbox/open?phone=" & SUBSTITUTE(MobilePhone, "+", ""), "Open chat")`.
- **Zoho CRM:** a formula field returning a string, or a URL field filled by a workflow field update: `Concat('https://app.bodhinoxconnect.in/inbox/open?phone=', ${Leads.Mobile})`.
- **HubSpot:** a calculated property is not a link; use a workflow "Set property value" on a URL property, or a custom card your own HubSpot
  developer builds. Keep the country code in the stored phone.
- **LeadSquared:** a custom field of type Link set by an automation from the mobile number.

## Send a WhatsApp template from a CRM workflow

Use `POST https://app.bodhinoxconnect.in/api/v1/messages` with an API key that has **only** the `messages:send` scope (Settings > API keys).
Headers: `Authorization: Bearer <key>` and `Content-Type: application/json`. Body for a template:

```json
{ "to": "+919876543210", "type": "template", "template": { "name": "order_update", "language": "en_US", "params": ["A123"] } }
```

A template is needed outside WhatsApp's 24-hour window, which is nearly always the case for a CRM-started message.

- **HubSpot:** workflow action **Send a webhook** (POST, JSON body). Webhook actions need Operations Hub Professional or higher.
- **Zoho CRM:** workflow rule > Instant action **Webhook** (POST, body type raw JSON, the key as a header).
- **Salesforce:** Flow **HTTP Callout** action with a **Named Credential** holding the key as a custom header. Never put the key in the flow itself.
- **LeadSquared:** automation action **Webhook** (POST) with the key in a header.

**No idempotency key:** `POST /api/v1/messages` has none. If the CRM's call times out or gets a 5xx, the message may have gone out. Do not
let the CRM retry the action by itself; check the person's chat in Bodhinox before sending again.

Keep the key only in the CRM's secure setting (a Named Credential or a secret header). If it leaks, delete it in Bodhinox and make a new one.
