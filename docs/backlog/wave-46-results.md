# Wave 46 results

Three batches: v3.0-b, v3.0-d and v3.0-e. All are off by default. Eleven additive migrations, `20270320100000` to `20270320300600`. They must finish before web and worker deploy: the inbox settings and the presence hook name new columns, with the switches on or off.

## What each batch gives

- **v3.0-b, more inbox filters.** The chat list can be filtered by last message dates, campaign received, one contact custom field, and who replied last. There is a Blocked view. Inside a chat, "Show notes only" hides everything except the team's notes. Every filter respects which chats a member may see, and bulk "all matching" acts on the same chats the list shows.
- **v3.0-d, routing, Busy and contact owner.** Routing rules can match contact fields (name, phone, email, company, city, custom fields). Automatic assignment skips members outside their shift, also in the round robin of flows and automations. Members get a Busy status (online, no automatic chats), and admins can set a member's status in Settings > Team. The first member who gets a chat can become the owner of a contact that has none.
- **v3.0-e, business hours in reports, and Excel.** After an admin presses Start measuring, reports show the median first reply time in business hours beside clock time. Requested, scheduled and saved reports can be Excel files, and chart cards can be downloaded as pictures.

## Switches

Each must be exactly `true`; unset means off. All are read at run time, so a restart is enough.

| Switch | Where | What it does |
| --- | --- | --- |
| `INBOX_FILTERS_V2_ENABLED` | web | the new filters, the Blocked view, notes only |
| `ROUTING_V2_ENABLED` | worker first, then web | contact field conditions; shifts in automatic assignment |
| `AGENT_STATUS_V2_ENABLED` | worker first, then web | Busy, statuses set by an admin, offline outside the shift |
| `CONTACT_OWNER_AUTO_ENABLED` | worker first, then web | offers the workspace setting for the automatic owner |
| `REPORT_BUSINESS_HOURS_ENABLED` | worker first, then web | business-hours reply times |
| `REPORT_XLSX_ENABLED` | worker first, then web | Excel reports and chart pictures |

Everything based on shifts also needs `WORKING_HOURS_V2_ENABLED` (wave 45).

## What the owner must do or decide

1. **Switches:** set them when wanted, worker first where the table says so, and wait until the worker is live before setting web.
2. **Automatic owner:** an admin also turns on "Make the assignee the contact's owner" in Settings > Inbox > Automatic assignment.
3. **Business hours:** an admin presses Start measuring in Analytics > Conversations. Measuring starts that day; earlier days show a dash.
4. **Excel and pictures:** after the pull request's build passes, open one Excel report and press Download picture on a chart card. Neither was checked in a browser.
5. **Confirm:** a scheduled Excel report is emailed as the usual sign-in link, not as an attachment as the master plan's test line says. This was a deliberate design choice.

## Known limits

- No screen of this wave was checked in a real browser.
- **v3.0-b:** returning to the newest message when notes only ends, and scrolling to a message after a jump, are untested in a browser, and there is no Playwright spec. If notes only is turned on while a jump to an old message is still loading, the jump can say the message was not found. Not covered: search inside notes, "replied to a campaign", relative dates in saved views, several custom field conditions at once, a count beside Blocked. The campaign picker lists the 100 newest campaigns.
- **v3.0-d:** a call that rings for everyone still rings in a tab an off-shift member left open. Chats assigned by a flow, an automation or the AI hand-off set no owner. A flow or automation step that names one member assigns to them outside their shift too. If every member is off shift, the round robin of flows and automations assigns nobody. With `ROUTING_V2_ENABLED` turned off again, a rule with contact conditions matches no chat; it can still be edited or turned off, but its contact conditions are locked.
- **v3.0-e:** a reply that reaches Bodhinox more than 48 hours after it was sent gets no business-hours time. If two waits in one chat start at the same instant, only the one with the later answer gets one. Revenue in the service and ads reports stays text in Excel, because the cell includes the currency. Stored times are deleted after 400 days. A release older than this one treats an Excel report as CSV and cannot find its file.

## Combining the batches

- The inbox settings read and save the resolve choices (v3.0-a), the away reply choice (v3.0-c) and the automatic owner (v3.0-d) together. The other Inbox cards leave the owner setting out of their own saves.
- Reports accept the ticket summary (v2.2-e) and Excel (v3.0-e) together, each behind its own switch.
- No migration was renamed. The batches redefine no SQL function; the three report format checks are supersets of the earlier ones.
