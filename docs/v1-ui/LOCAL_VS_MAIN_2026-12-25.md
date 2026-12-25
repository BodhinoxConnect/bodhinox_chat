# Local and main compared, 25 December 2026

Compared: local `0d3d8bb8d` (the P4 UI work) with main `b7e5b087f` (pull request 282). They split at `f7902dc80` (21 December).

System A has put P4 into main in eight parts (pull requests 275 to 282). Of the about 1,440 files changed locally, 1,033 were already the same in main.

## 1. Only in local: missing in main

Kept in the merged copy. **Sample** means made-up data, nothing is saved.

| Screen | What main does not have | Real or sample |
| --- | --- | --- |
| Settings | The Shop group: Store, Selling, Customers, Other. Main opens store settings on their own page | Real |
| Shop product page | Tapping a size that does not go with the chosen colour changes the colour and says so. Main greys that size out | Real |
| Automation, booking starter flows | Today, Tomorrow and Other date buttons in 5 starter flows. Main asks the customer to type the date | Real |
| Settings, WhatsApp | No repeated shortcuts on the WhatsApp page. Main shows them | Real |
| All screens | 65 shorter or clearer English texts, with their translations, such as "Add list" for "Create list" | Real |
| Demo data | Seed scripts for features and chat windows, sample profile for demo numbers | Local tool |
| Contacts | Companies | Sample |
| Leads | Quotes, CSV import and export; Tasks while its switch is off | Sample |
| Campaigns | WhatsApp link and QR maker in the New campaign menu; delivery options (retry, SMS backup) in the last step | Link maker works; options are sample |
| Automation, Rules | Lead routing card | Sample |
| Instagram | Growth tools and Link in bio pages, comment Tools tab, DM rules, FAQ writer, audience card | Sample |
| Khaga AI | More skills cards | Sample |
| Inbox | Call note button; ticket, voice note text and "someone else is replying" samples while the real ones are off | Sample |
| Appointments | Google Calendar card while the real one is off | Sample |
| Analytics, Team | Sales targets, AI chat review | Sample |
| Pricing page | Plan table while no online plan is active | Sample |
| Workspace settings | Indian languages that are not switched on, shown as not selectable | Sample |
| Documents | 33 plan and gap documents in `docs/product`, `docs/v1-ui` and `docs/superpowers` | Documents |

## 2. Only in main: was missing in local

All of it is in the merged copy, with 136 more database migrations. Most of it is behind a switch that is off until someone turns it on.

- **Inbox:** new filters and a Blocked view, archive, hand back to the AI and summary on resolve, chat export with files, message a new number, message sound, quick replies under Instagram AI answers.
- **Customer tickets:** Tickets page, ticket fields and views, tickets on a contact.
- **Team:** Busy status, shifts and holidays, routing by contact field and workload, contact owner.
- **Campaigns:** list tools, labels and archive, cost cap, fallback values, a picture per person, quiet hours and a weekly limit.
- **Templates:** folders, a Hindi library, one-tap templates, AI help.
- **Contacts:** import into a list, frozen segments, campaign button and form answer conditions.
- **Orders:** pay-now offers for COD, payment reminders, COD follow-up and cancel, store refunds, link page without a shop.
- **Bookings:** Google Calendar, Calendly, Zoho Bookings.
- **Website chat:** flows and pop-ups that collect numbers.
- **Ads:** automatic reply to ad leads, safer budget and picture handling.
- **AI:** exact answers, orders for goods that ship, daily price refresh.
- **Integrations:** IndiaMART, CRM backfill, API key expiry, richer webhooks.
- **Reports:** business-hours reply times, Excel files, Download picture on charts.
- **Languages:** Telugu, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi.

## 3. Both had it, but different: main's version was used

- Connecting a WhatsApp number with an access token is back, under Add number, Advanced. Local had removed it.
- Sales figures in dashboards are for admins and owners only. Local also showed them to agents.
- A finished web form no longer starts WhatsApp-form automations.
- A bulk price edit is refused if a price changed after the preview.
- A template row says "Use" where local had an arrow, because one click can send it.
- The date step, ticket, calendar and link page code: main has the real version, so the local copy in `src/components/flows/date-answer.ts` was dropped and the shop's `/links` page moved to main's new place.

- Festive banner texts (Diwali, Holi, Eid, Christmas, New Year, summer sale) stay English in Hindi and Arabic, because they are saved into the shop.

## Known gaps after the merge

- 608 local texts, most of them on sample screens, have no Hindi yet (2,734 before the merge). German, French, Chinese and Arabic cover 93% of the daily screens, and the check asks for 95%. Five tests in `src/i18n/messages.test.ts` fail for this; they failed locally before the merge too. Main would refuse the work until they are translated.

## Backup

The local work as it was before the merge: git tag `backup/local-ui-2026-12-25`, and `E:\bodhinox_backups\2026-12-25-before-main-merge`.
