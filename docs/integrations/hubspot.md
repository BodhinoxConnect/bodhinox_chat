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
- We look for the person by phone, then by email. Someone already in HubSpot is **linked and never changed** (apart from the optional chat link field and **Send later changes**, both below). Otherwise one contact is created.
- When several match, the oldest is linked.
- **Possible match:** a number in HubSpot without its country code (`98765 43210`) may belong to a person in another country, so a phone match like that is never linked. The same email still links. Otherwise nobody is linked or added, and the log says **Skipped**, "Possible match without a country code". Find the number in HubSpot, write it with its country code (`+91 98765 43210`), then press **Try again**: the same number is linked, another one is left alone and the contact is added. The same goes for a number of 11 digits or fewer that has its country code but no `+`.

## What is not sent

- Unless an admin uses the two options under [Existing contacts and later changes](#existing-contacts-and-later-changes-left-b): contacts that existed before connecting, imports, bulk additions and merges. Contacts that arrive one at a time from a store, a lead form or the API are new contacts and **are** sent, also when many arrive together.
- Contacts without a phone number, such as most Instagram contacts.
- Later changes to a contact (same section), and deletions.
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
Unless **Send later changes** is on, this is the only change Bodhinox makes to a record it found, and it replaces whatever the field held: use a dedicated, empty URL or text field. Records linked earlier are not changed (no backfill), and a contact re-linked to another record does not get it again. The log shows it as kind "Chat link";
an unclear outcome waits under Needs review. No new HubSpot scope: `crm.objects.contacts.write` covers it. See [the recipes](crm-whatsapp-recipes.md) for the link without a write and for
sending from HubSpot.

## Existing contacts and later changes (left-b)

Behind `CRM_BACKFILL_ENABLED` (web and worker, off by default); the same for all four CRMs. It stays off until it is proven on one live CRM test account.

**Send existing contacts** shows how many contacts would be sent and which fields, then asks before it starts.

- It takes contacts with a phone number that are not linked and were not tried in the last 90 days (the log's life), imported ones included, at most 2,000 per run. Start another run for the rest.
- Each one is handled like a new contact: looked up by phone and email, linked when found, added once when not. A second run adds nobody twice. It works with **Send new contacts** off too.
- **Stop** ends the run; up to 100 contacts that are already queued still go out. The next run continues with the rest.
- The log shows how each contact ended. One HubSpot refused is tried again there, not by a new run. One that never reached HubSpot (sign-in broken, workspace paused, job lost for 30 minutes) goes with the next run.
- Each contact takes about 2 to 3 HubSpot API calls. To confirm: whether the account's daily API allowance covers a full run.

**Send later changes** (a switch per connection, off until an admin turns it on): when the name, phone, email, company or city of a **linked** contact changes in Bodhinox, what changed is written over the same fields in HubSpot.

- Only the core details and the fields chosen under **Choose fields** are written, and only the ones that changed since they were last sent. To tell, Bodhinox keeps a short salted hash per field with the link, never the value.
- The name is written only on records Bodhinox added: names here also come from WhatsApp and Instagram profiles. A name that is just the phone number is not sent, and neither is one whose last name was removed (HubSpot would show the new first name with the old last name).
- A contact edited while it is being sent for the first time: the edit follows as a normal change a few seconds later.
- A value cleared in Bodhinox clears nothing in HubSpot. Nothing is read back from HubSpot into the contact.
- A changed custom field alone sends nothing: it goes out with the next change of a core detail. Imports, bulk actions and merges send no changes.
- A record that was already in HubSpot and was linked before this option existed: its first change only sets the starting point (the log says "First change kept as the starting point, not sent"), and later ones are sent.
- An unclear outcome waits under **Needs review**, and later changes of that contact wait with it. After either answer there, the contact's current values go out.
- When HubSpot refuses one value (an email that belongs to another contact), the whole change is refused and stays in the log as failed. Correct the value, then use **Try again**.
- No new HubSpot scope: `crm.objects.contacts.write` covers it.

## Signing in again

When HubSpot stops accepting the sign-in, admins get one notification and the card says **Needs attention**. Reconnecting the same HubSpot account keeps the links. Connecting a different one removes them.

## Disconnecting and deleting

- **Disconnect** deletes the sign-in, the links and the log in Bodhinox. It does not uninstall the app in HubSpot: do that in HubSpot under **Settings > Integrations > Connected Apps**.
- Deleting a person's data in Bodhinox removes their link and log rows. It does **not** delete the person in HubSpot. Delete them there too.
- Deleting the workspace removes everything above. Workspace exports do not include the connection.
