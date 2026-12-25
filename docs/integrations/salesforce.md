# Salesforce

Off by default (`CRM_SALESFORCE_ENABLED`). An admin connects one Salesforce organisation per workspace in **Settings > Integrations > Salesforce**. A workspace can have more than one CRM connected; each counts toward the plan's integrations.

## Set up the Salesforce app (owner, once)

1. In a Salesforce Developer Edition organisation, create an **External Client App** that can be used by other organisations.
2. Add the callback URL `<APP_URL>/api/integrations/crm/salesforce/callback`.
3. Choose the scopes `api` and `refresh_token`. Require PKCE, require the client secret, and turn on refresh token rotation. Leave the IP allow-list for refresh requests off.
4. Set `CRM_SALESFORCE_CLIENT_ID` (consumer key), `CRM_SALESFORCE_CLIENT_SECRET` and `CRM_SALESFORCE_ENABLED=true` on Bodhinox-Web and Bodhinox-Worker. `CRM_SALESFORCE_REDIRECT_URI` is only needed when the address differs from step 2.
5. Do the live checks in `docs/deployment/railway.md` (Salesforce) first.

## What the customer needs

- A Salesforce edition **with API access**. Without it the sign-in ends with a clear message and nothing is stored.
- A Salesforce admin may have to install or approve the app first.
- The person who signs in needs **API Enabled**, and read and create access on leads or contacts (whichever is added). Read access on both finds more people who are already there. Create access on tasks is for notes and calls, which are not used yet.
- An organisation address that ends in `.my.salesforce.com`, and sign-in at `login.salesforce.com` or `test.salesforce.com`. Government, China and Experience Cloud addresses, and organisations that only allow their own sign-in page, cannot be connected.

## The two choices

- **Production or Sandbox:** where the admin signs in.
- **Leads or Contacts:** what a new person becomes. Contacts are created without an account, so only their owner and Salesforce admins may see them, and the company is not sent.

To change them later, choose **Change sign-in choices** in the card's menu and sign in to the same organisation. The links and settings stay, except that switching between leads and contacts clears **Choose fields** (leads and contacts do not have the same fields): choose them again afterwards. Signing in to another organisation, including a sandbox, starts again empty.

## What is sent

- Each **new contact with a phone number**, about a minute after it is created: name, phone (as Mobile), email, company (leads), city, and up to 20 custom fields the admin chose. Only text fields can be chosen.
- We look for the person by phone, then by email, among contacts and leads. Someone already there is **linked and never changed** (apart from the optional chat link field, below). A contact wins over a lead, and the oldest wins when several match. A **converted lead** is linked as the contact it became.
- Otherwise one lead or contact is created. Salesforce requires a last name, and a company on a lead: without them we send the first name or number, and `[not provided]`.
- Long names, companies and cities are cut to Salesforce's limits. **Chosen custom fields are not cut**: a value longer than the Salesforce field holds (often 255 characters) makes Salesforce refuse the whole person, and "Try again" will not help until the value is shorter or the field is mapped elsewhere. Map long answers to a Long Text Area field. Email and number fields cannot be chosen, because free text would be refused there.
- Choosing **Leads** or **Contacts** again with a different answer clears the chosen fields and the fields to show, because they belong to one object. Signing in to another organisation, including a sandbox, removes the links, the log and the chosen fields; the dialog says so before sign-in.
- Notes and calls (from v2.1-i and v2.1-j) are dated by their UTC day, since a Salesforce task has a date and no time. Those batches should pass the workspace's local day.

Salesforce's search can lag a few seconds behind. A person added in Salesforce moments before they write to you can still be added a second time.

## Details beside the chat

The contact panel shows the linked lead or contact as described in `docs/integrations/hubspot.md`. **Fields to show** offers only fields that leads and contacts both have, since a linked person can be either. Record ids and lookup fields (such as Owner ID) are not offered. A **converted lead** is read on the contact it became; its status and company stay empty there.

## What is not sent

The same as for HubSpot: contacts that existed before connecting, imports, bulk additions and merges, contacts without a phone number, later changes and deletions, and contacts that arrive while sending is off. See `docs/integrations/hubspot.md`.

## When Salesforce refuses

The log names the reason. **Duplicate rules** are respected: when one blocks a new record we look for the person by email once more and link them, otherwise the row says *Already there, but could not be linked*. A **validation rule** or a **required field** of the organisation has to be changed in Salesforce, or the field added under **Choose fields**; then press **Try again**.

A row that says **Not sure** means Salesforce did not answer while we were creating the record: nothing is sent again by itself. Check Salesforce, then press **Try again** (it looks the person up first), or choose **It was sent** under **Settings > Needs review**.

## Chat link field (v2.1-k)

Optional and off by default. Under **Choose fields**, an admin picks a text field of Salesforce that is not filled from a custom field. Every
contact linked after that gets a link that opens the person's chat in Bodhinox written into it, once (`APP_URL/inbox/open?phone=<digits>`).
This is the only change Bodhinox makes to a record it found, and it replaces whatever the field held: use a dedicated, empty URL or text field. Records linked earlier are not changed (no backfill), and a contact re-linked to another record does not get it again. The log shows it as kind "Chat link";
an unclear outcome waits under Needs review. A converted lead gets it on its contact. The field must be editable for the connected user. See [the recipes](crm-whatsapp-recipes.md) for the link without a write and for
sending from Salesforce.

## Signing in again

Salesforce ends a sign-in that was not used for **30 days**, so a workspace with no new contacts for that long has to sign in again. The same happens when Salesforce renewed the sign-in but its answer was lost. Admins get one notification and the card says **Needs attention**. Signing in to the same organisation keeps the links; a different one removes them.

## Disconnecting and deleting

- **Disconnect** deletes the sign-in, the links and the log in Bodhinox. It does not remove the app in Salesforce: a Salesforce admin does that in Setup, where connected and external client apps and their OAuth usage are listed.
- Deleting a person's data in Bodhinox removes their link and log rows. It does **not** delete the person in Salesforce. Delete them there too.
