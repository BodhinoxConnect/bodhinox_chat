# Zoho CRM

Off by default (`CRM_ZOHO_ENABLED`). An admin connects one Zoho organisation per workspace in **Settings > Integrations > Zoho CRM**. A workspace can have HubSpot and Zoho CRM connected together; each counts toward the plan's integrations.

## Set up the Zoho app (owner, once)

1. In Zoho's API Console, create a **Server-based Application**.
2. Add the redirect URL `<APP_URL>/api/integrations/crm/zoho/callback`.
3. In the client's settings, turn on every data centre and choose **the same client secret for all data centres**.
4. Set `CRM_ZOHO_CLIENT_ID`, `CRM_ZOHO_CLIENT_SECRET` and `CRM_ZOHO_ENABLED=true` on Bodhinox-Web and Bodhinox-Worker. `CRM_ZOHO_REDIRECT_URI` is only needed when the address differs from step 2.
5. Do the live checks in `docs/deployment/railway.md` (Zoho CRM) first.

We ask for access to read and add leads and contacts, to add notes and calls, and to read the field list and the organisation's name. There is no access to change or delete anything. Notes and calls are not used yet; they are asked for now so that nobody has to connect again later.

## Data centres

United States, Europe, India, Australia, Japan, Saudi Arabia and Canada. Zoho sends the admin to the right one by itself. China, the United Kingdom, and Zoho's sandbox and developer organisations cannot be connected.

## What is sent

- Each **new contact with a phone number**, about a minute after it is created: name, phone (in Zoho's **Mobile**), email, company, city, and up to 20 custom fields the admin chose.
- We look for the person by phone, then by email, each time in **Leads** and then in **Contacts**, including leads still waiting for approval (for example from a web form). Someone already in Zoho is **linked and never changed** (apart from the optional chat link field, below). Otherwise one **lead** is created.
- The phone lookup reads Phone and Mobile (and Home and Other phone on contacts). When Zoho finds someone by another phone field, such as a custom **WhatsApp number**, we read the module's phone fields and check those too. If Zoho finds someone whose numbers we cannot read (for example because the organisation hides them from the API), nothing is added: the log says **A record in the CRM may be this person** and an admin links or adds them in Zoho.
- When several match, the oldest is linked.
- Zoho needs a last name. A contact with one name gets it as the last name; a contact without a name gets the phone number.
- Zoho's own workflows run for these leads, as for any new lead.

What is not sent, the log, **Try again** and **Not sure** work as for HubSpot: see `docs/integrations/hubspot.md`.

## Extra fields

Only writable single-line text and text area fields of leads can be chosen. Numbers, dates, dropdowns, lookups and website, email and phone fields cannot, because Zoho checks their form. A chosen field gets at most 255 characters. A text field set shorter than its value in Zoho refuses the lead, and the log says a value was not accepted. If a lead layout has another **required** field, Zoho refuses the lead and the log says so: make the field optional in Zoho, or fill it from a custom field, then press **Try again**.

## Good to know

- Zoho's search can be a little behind. A lead typed into Zoho seconds before the same person writes to you may be missed and added again.
- A lead that is converted in Zoho after we linked it keeps its old link.
- **Fields to show** beside the chat offers only fields that leads and contacts both have, since a linked person can be either.
- Zoho keeps 20 sign-ins per Zoho user and drops the oldest. An agency that connects more than 20 workspaces with one Zoho user will see the oldest one ask for a new sign-in. Use a different Zoho user.
- Our calls use the organisation's daily Zoho API credits, which its other tools use too.

## Chat link field (v2.1-k)

Optional and off by default. Under **Choose fields**, an admin picks a text field of Zoho CRM that is not filled from a custom field. Every
contact linked after that gets a link that opens the person's chat in Bodhinox written into it, once (`APP_URL/inbox/open?phone=<digits>`).
This is the only change Bodhinox makes to a record it found, and it replaces whatever the field held: use a dedicated, empty URL or text field. Records linked earlier are not changed (no backfill), and a contact re-linked to another record does not get it again. The log shows it as kind "Chat link";
an unclear outcome waits under Needs review. It needs `ZohoCRM.modules.leads.UPDATE` and `ZohoCRM.modules.contacts.UPDATE`. An ordinary sign-in never asks for them, so a workspace that does not use the chat link keeps the read-and-create consent only. **Choose fields** offers **Sign in to allow the chat link** instead of the field list until the connection holds them; that sign-in asks for the two UPDATE scopes too, and the field can be picked once Zoho granted them. Connecting again from the card later keeps asking for them while the connection has them. Workflows on the record are not started by this write (`trigger: []`). See [the recipes](crm-whatsapp-recipes.md) for the link without a write and for
sending from Zoho CRM.

## Disconnecting and deleting

- **Disconnect** deletes the sign-in, the links and the log in Bodhinox. To remove our access in Zoho too, open **Connected Apps** in the security settings of the Zoho account that connected.
- Deleting a person's data in Bodhinox removes their link and log rows. It does **not** delete the person in Zoho. Delete them there too.
- Deleting the workspace removes everything above. Workspace exports do not include the connection.

## Existing contacts and later changes (left-b)

As for [HubSpot](hubspot.md#existing-contacts-and-later-changes-left-b), off by default. **Send existing contacts** works with an ordinary sign-in. **Send later changes** writes to records, so it needs the same access as the chat link: an admin first uses **Choose fields > Sign in to allow the chat link**. Until then the switch cannot be turned on. On a Zoho Contact the city is written to `Mailing_City` and the company is left out (field names to confirm on a live account).
