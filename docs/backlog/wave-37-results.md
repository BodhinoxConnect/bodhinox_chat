# Wave 37 results

Two batches, both off by default. Eight additive migrations, `20270316100000` to `20270316100700`, all from v2.2-e.

| Batch | What it gives | Switch |
|---|---|---|
| v2.2-e | Customer tickets, part 2: a Tickets page, alerts, webhooks, a report and the "your ticket is solved" message | `CUSTOMER_TICKETS_ENABLED` (made in wave 36; now read by Bodhinox-Worker too) |
| v2.2-c | Building a flow on the real canvas on a phone | `FLOW_PHONE_CANVAS_ENABLED` on Bodhinox-Web (new) |

## Customer tickets, part 2 (v2.2-e)

- **Sales > Tickets** lists all tickets a member may see, with filters, private saved views and the workspace's own ticket fields.
- One alert when a ticket is due soon (from 09:00 on a picked due day, an hour before an exact time) and one when it is overdue. They use the existing task reminder setting.
- While solving a ticket, an agent can tick a box to send the customer a WhatsApp message. At most one per solve, only inside the 24-hour window, never to a contact who opted out or is blocked. An unclear send waits in **Settings > Needs review** (**Send again** or **Was sent**).
- Webhooks `ticket.created` and `ticket.status_changed` (ids only) and a ticket summary report (admins).

**Owner must do or decide**

- To switch on: `CUSTOMER_TICKETS_ENABLED=true` on Bodhinox-Worker first, wait until it is live, then on Bodhinox-Web. If the variable is already set on web from wave 36, set it on the worker as soon as this is deployed.
- Confirm the 09:00 alert time (workspace time zone); the plan did not name one.
- If customers should get the solved message, write it and turn it on in **Ticket settings**. It is off until then.

**Known limits**

- The overdue alert for a picked due day comes when that day ends, about midnight in the workspace's time zone.
- A ticket given today's date after 09:00 alerts its assignee straight away.
- Changing the workspace time zone does not move the alert time of due dates already saved.
- **Send again** follows the normal rules: with the 24-hour window closed or the ticket changed, nothing is sent and the ticket shows the reason.
- Removing a choice of a ticket field does not say how many tickets use it and leaves no history row.
- Not built: SLA policies, a public ticket API, and the solved message on Instagram, website chat or as a template.

## Flow canvas on a phone (v2.2-c)

- Below 768 px people can tap to add steps, tap a dot to choose where it leads, press and hold to move a step, pinch to zoom, and edit settings in a sheet from the bottom. The Simple builder stays available.

**Owner must do or decide**

- To switch on: `FLOW_PHONE_CANVAS_ENABLED=true` on Bodhinox-Web.
- Then build a small flow on a real iPhone and a real Android phone and set it live. This is the plan's "Done when" and is still open.

**Known limits**

- Tested only with Chromium's touch emulation. Press and hold on iPhone Safari is unproven.
- The tap area around a dot shrinks with zoom: about 40 px at full size, less when a large flow is fitted to the screen.
- In a narrow desktop window a mouse user clicks dots to connect steps and cannot drag a line. This is intended.
