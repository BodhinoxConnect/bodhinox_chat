# HubSpot

Off by default (`CRM_HUBSPOT_ENABLED`). An admin connects one HubSpot account per workspace in **Settings > Integrations > HubSpot**.

## Set up the HubSpot app (owner, once)

1. In a HubSpot developer account, create a public app that uses OAuth.
2. Add the redirect URL `<APP_URL>/api/integrations/crm/hubspot/callback`.
3. Ask for exactly these scopes: `crm.objects.contacts.read`, `crm.objects.contacts.write`, `crm.objects.owners.read`. The last one is for showing the owner later, so nobody has to connect again.
4. Set `CRM_HUBSPOT_CLIENT_ID`, `CRM_HUBSPOT_CLIENT_SECRET` and `CRM_HUBSPOT_ENABLED=true` on Bodhinox-Web and Bodhinox-Worker. `CRM_HUBSPOT_REDIRECT_URI` is only needed when the address differs from step 2.

HubSpot shows a warning on the sign-in page, and limits how many accounts can install the app, until HubSpot has verified or listed it.

## What is sent

- Each **new contact with a phone number**, about a minute after it is created: name, phone, email, company, city, and up to 20 custom fields the admin chose.
- We look for the person by phone, then by email. Someone already in HubSpot is **linked and never changed** (apart from the optional chat link field, below). Otherwise one contact is created.
- When several match, the oldest is linked.
- **Possible match:** a number in HubSpot without its country code (`98765 43210`) may belong to a person in another country, so a phone match like that is never linked. The same email still links. Otherwise nobody is linked or added, and the log says **Skipped**, "Possible match without a country code". Find the number in HubSpot, write it with its country code (`+91 98765 43210`), then press **Try again**: the same number is linked, another one is left alone and the contact is added. The same goes for a number of 11 digits or fewer that has its country code but no `+`.

## What is not sent

- Contacts that existed before connecting, imports, bulk additions and merges. Contacts that arrive one at a time from a store, a lead form or the API are new contacts and **are** sent, also when many arrive together.
- Contacts without a phone number, such as most Instagram contacts.
- Later changes to a contact, and deletions.
- Contacts created while the switch is off, sending is turned off, or HubSpot needs a new sign-in. They are not sent later either.
- Contacts created while the workspace is paused. The log shows them as skipped; press **Try again** there once the workspace is active.

## The log

**View log** shows what was sent in the last 90 days. A failed row, and one skipped over a possible match, has **Try again**. A row that says **Not sure** means HubSpot did not answer while we were creating the contact: nothing is sent again by itself. Check HubSpot, then press **Try again** (it looks the person up first), or choose **It was sent** under **Settings > Needs review**. Such rows are kept after 90 days.

## Details beside the chat

When HubSpot is connected, the contact panel in the inbox and the contact page show the linked HubSpot record: its name, owner, lifecycle stage, company, last activity and up to 8 more fields an admin picks, with **Open in HubSpot**.

- **Who sees it:** every member who can open the contact in this workspace. Members whose phone numbers are hidden see numbers in these values hidden too. Viewers see the values without buttons.
- **The values are a copy.** They are read from HubSpot when the panel opens and the copy is older than 15 minutes, and when someone presses **Refresh** (at most one read per contact every 30 seconds). The time shows how old the copy is. If HubSpot does not answer, the old values stay with a note.
- **Shown as text.** Nothing from HubSpot is shown as a link or formatting. The only link is the record's own page on `app.hubspot.com`.
- **Choice fields** show the value HubSpot stores, except the lifecycle stage and the owner, which show their names.
- **Fields to show:** admins pick them under **Settings > Integrations > HubSpot > Fields to show**, from every HubSpot contact field that is not hidden or marked sensitive. A field removed in HubSpot is marked **No longer in HubSpot** until it is unticked.
- **Add to HubSpot:** a contact that is not linked can be added by an agent or above, even while sending new contacts is off. We look for the person first, as above, and add them only when nobody matches. A contact without a phone number cannot be added. When an earlier try is **Not sure**, the button is replaced by a note: an admin checks it under **Needs review**.
- **Privacy:** the copy is kept with the link. Deleting a person's data, disconnecting and the 90-day clean-up of the log remove it as before. The workspace export now includes the links with the copied values (`crm_record_links`), never the sign-in.

## Chat link field (v2.1-k)

Optional and off by default. Under **Choose fields**, an admin picks a text field of HubSpot that is not filled from a custom field. Every
contact linked after that gets a link that opens the person's chat in Bodhinox written into it, once (`APP_URL/inbox/open?phone=<digits>`).
This is the only change Bodhinox makes to a record it found, and it replaces whatever the field held: use a dedicated, empty URL or text field. Records linked earlier are not changed (no backfill), and a contact re-linked to another record does not get it again. The log shows it as kind "Chat link";
an unclear outcome waits under Needs review. No new HubSpot scope: `crm.objects.contacts.write` covers it. See [the recipes](crm-whatsapp-recipes.md) for the link without a write and for
sending from HubSpot.

## Signing in again

When HubSpot stops accepting the sign-in, admins get one notification and the card says **Needs attention**. Reconnecting the same HubSpot account keeps the links. Connecting a different one removes them.

## Disconnecting and deleting

- **Disconnect** deletes the sign-in, the links and the log in Bodhinox. It does not uninstall the app in HubSpot: do that in HubSpot under **Settings > Integrations > Connected Apps**.
- Deleting a person's data in Bodhinox removes their link and log rows. It does **not** delete the person in HubSpot. Delete them there too.
- Deleting the workspace removes everything above. Workspace exports do not include the connection.
