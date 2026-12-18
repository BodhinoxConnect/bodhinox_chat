# LeadSquared

Off by default (`CRM_LEADSQUARED_ENABLED`). An admin connects one LeadSquared account per workspace in **Settings > Integrations > LeadSquared** with that account's own keys. There is no Bodhinox app to set up in LeadSquared.

## Find the host and the keys

1. In LeadSquared open **My Account > Settings > API and Webhooks**.
2. Copy the **API host** (for example `api-in21.leadsquared.com`), the **access key** and the **secret key**.
3. Use the keys of an **admin user**. The keys belong to that user: they stop working when the user is deactivated, and new leads are created in that user's name.

These hosts are accepted: `api`, `api-us11`, `api-in21`, `api-in22`, `api-me61`, `api-ir31` and `api-ca12`, each followed by `.leadsquared.com`. A new LeadSquared region has to be added to the table in `src/lib/integrations/crm/leadsquared/config.ts`. If the pasted region is not the account's own, the right one is used.

The keys are tested before they are saved. They are stored encrypted, never shown again, and sent to LeadSquared in request headers only.

**Activity code for calls (optional):** the code of your own activity type in LeadSquared. It will be used when calls are saved to LeadSquared (v2.1-j); without it a call becomes a note. The activity must not have required fields. Contacts are sent the same way with or without it.

## What is sent

- Each **new contact with a phone number**, about a minute after it is created: name, phone, email, company, city, and up to 20 text or number custom fields the admin chose (`mx_...` fields in LeadSquared).
- We look for the person by phone, then by email. Someone already in LeadSquared is **linked and never changed** (apart from the optional chat link field, below). Otherwise one lead is created.
- LeadSquared returns only one lead for a phone number, the one with the latest activity. If several leads share a number, that one is linked.

Contacts from before connecting, imports, bulk additions, merges, contacts without a phone number and later changes are not sent. The rules are the same as in [HubSpot](hubspot.md).

## The log

**View log** shows the last 90 days. A failed row has **Try again**. **Not sure** means LeadSquared gave no clear answer while we were creating the lead: nothing is sent again by itself. Check LeadSquared, then press **Try again** (it looks the person up first), or choose **It was sent** under **Settings > Needs review**. "The CRM requires a field we do not send" means a lead field is mandatory in LeadSquared: make it optional there or add it under **Choose fields**.

## Chat link field (v2.1-k)

Optional and off by default. Under **Choose fields**, an admin picks a text field of LeadSquared that is not filled from a custom field. Every
contact linked after that gets a link that opens the person's chat in Bodhinox written into it, once (`APP_URL/inbox/open?phone=<digits>`).
This is the only change Bodhinox makes to a record it found, and it replaces whatever the field held: use a dedicated, empty URL or text field. Records linked earlier are not changed (no backfill), and a contact re-linked to another record does not get it again. The log shows it as kind "Chat link";
an unclear outcome waits under Needs review. It uses `Lead.Update`; the keys need permission to edit leads. See [the recipes](crm-whatsapp-recipes.md) for the link without a write and for
sending from LeadSquared.

## Replacing the keys

Press **Replace keys**. Enter the activity code again if you use one. Keys of the same LeadSquared account keep the links and the log; keys of another account clear them. When LeadSquared refuses the stored keys, admins get one notification and the card says **Needs attention**.

## Request limits

LeadSquared allows a number of API calls per five seconds and per day that depends on the plan. One contact usually takes up to four calls, five when LeadSquared reports the lead already exists (more if the keys are refused once and the work runs again), and a workspace's contacts are sent one at a time. When LeadSquared says there were too many requests, the contact is tried again later.

## Disconnecting and deleting

- **Disconnect** deletes the keys, the links and the log in Bodhinox. The keys keep working in LeadSquared: reset them there to remove all access.
- Deleting a person's data in Bodhinox removes their link and log rows. It does **not** delete the lead in LeadSquared. Delete it there too.
