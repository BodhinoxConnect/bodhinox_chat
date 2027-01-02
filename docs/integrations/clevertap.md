# CleverTap (backlog 276)

Off by default: `CLEVERTAP_ENABLED`. One CleverTap project per workspace, connected by an admin with its region, project ID and passcode.

**State on 2 January 2027:** the server part (connection, sending, webhook) and the settings card are built. Keep it off until the list at the end of this page was gone through with a real account. Nothing was ever sent to CleverTap: the tests use answers written from the public pages below.

## The card

Settings, Integrations, CleverTap (`src/components/settings/integrations/clevertap-card.tsx`). Only admins see it, and only while `CLEVERTAP_ENABLED` is on for web; there is no build variable.

- **Connect:** region, project ID and passcode are tested with CleverTap, then stored. "Enter the passcode again" in the menu tests and replaces the passcode of the same project, and asks again for refused deletions. For another project disconnect first.
- **What goes out:** the contact details and events below, and "Send all contacts", which asks first.
- **Webhook:** the address, the header and its secret (shown once; a new one can be made in the menu), and the newest 20 calls with what became of them. Calls need the plan feature `api_access`; the card says so where it is missing.
- **Take over opt-outs:** off, with a warning in view and a question before it goes on.
- **Disconnect:** asks first, and says how many delete requests CleverTap has not accepted yet, because they are dropped.
- **Custom roles:** every change but disconnecting also needs Manage in Contacts.

With the switch off the card is hidden, so disconnect before switching off for good (the address for it, `DELETE /api/integrations/clevertap`, still answers).

## What goes out

The worker sends in batches, about once a minute (`src/lib/integrations/clevertap/push.ts`).

- **Contacts:** name, phone, email, city, tags and opt-in state, each only when chosen. Phone is the full number with `+`. Custom fields are not sent.
- **Events:** messages received, message states, orders and forms, each only when chosen. They carry ids, states, the channel and the amount, never a text, an answer or a number. Campaign messages count only when they are written into a chat.
- **Identity:** our contact ID. A person who already has a profile from the shop's own app therefore gets a second one.
- **Opt-out:** always sent, as `MSG-whatsapp: false`. An opt-in is only a property (`Bodhinox Opt In`) and never switches messages on in CleverTap.
- **Repeats:** a profile may be sent twice without harm. An event whose answer was lost is kept as unclear for 7 days and never sent again by itself.

## Contacts that go

When a contact is erased, deleted or merged away, its waiting rows go at once and CleverTap is asked to delete the profile, by contact ID only. The request is repeated until CleverTap accepts it; a refused one is set aside, counted in the settings and asked for again after connecting again. CleverTap's pages differ on what happens then: one says the profile goes after 24 hours and its events are left out of every query, the other says about 48 hours and that events are kept under CleverTap's own retention policy. Disconnecting drops requests that were not sent yet, and leaves everything already sent in CleverTap.

## Export and workspace deletion

The workspace export leaves the connection and its waiting rows out, like every provider connection: they hold credentials and ids only. Deleting a workspace deletes them with it; profiles already in CleverTap stay there, so delete them in CleverTap first if they must go.

## What comes in

`POST /api/hooks/clevertap/<key>` with the secret in the header `X-Bodhinox-Secret`. In a CleverTap webhook campaign choose "Profile variables and custom key value pairs", add the header, and name what should happen in the key-value pairs:

| Key | Value |
|---|---|
| `bodhinox_tag` | The name of an existing tag |
| `bodhinox_flow` | The name of one active WhatsApp flow |

- Only people who are contacts already, found by our contact ID or by the phone number with its country code. Nobody is created.
- A missing name or email is filled in; an existing one is never replaced.
- Nobody is ever opted in. `whatsappSubscription: false` opts a contact out only when the admin chose that. Leave that choice off until test 5 below is done: we never send CleverTap an opt-in, so it may call every profile unsubscribed, and nothing here opts those contacts back in.
- A flow starts under the same checks as an incoming webhook link: plan (`api_access`), suspension, opt-out, block, number, paused bot, entry limits.
- CleverTap sends no ID with a call and repeats one it got no answer to. The same person in the same call counts once in 24 hours, so a campaign that sends exactly the same twice in a day acts once.
- At most 1 MB, 1,000 people and 300 calls a minute. A test call (`is_test`) changes nothing. A wrong address and a wrong secret answer the same 404.

## Sources

Read on 2 January 2027 on developer.clevertap.com: `upload-user-profiles-api`, `upload-events-api`, `delete-user-profile-api`, `api-request-limit`, `common-api-components` (region hosts), `api-faqs`, `api-quickstart-guide`; on docs.clevertap.com: `create-message-webhook`, `setup-webhooks`; `gdpr` only as a search summary. Some pages name `eu1.api.clevertap.com` for Europe; the region table, which is used here, says `api.clevertap.com`.

## To try with a real account before switching on

1. A wrong passcode is refused when connecting (`dryRun=1` must answer 401 for it).
2. Each region in use, Europe first.
3. A contact with and without an opt-out, tags as text, one event of each kind.
4. Erase a test contact and see its profile go (the passcode must be allowed to delete).
5. A webhook campaign: the shape of the call, the header, the answer within 3 seconds, a repeat, and the real value of `whatsappSubscription`.
