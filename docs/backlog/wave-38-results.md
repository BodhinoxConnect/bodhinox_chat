# Wave 38 results

One batch, off by default. Three additive migrations, `20270317100000` to `20270317100200`.

| Batch | What it gives | Switch |
|---|---|---|
| v2.2-h | Bookings made in Calendly or Zoho Bookings show up under Appointments | `EXTERNAL_BOOKINGS_ENABLED` on Bodhinox-Web (new, exactly `true`) |

Not in this wave: v2.2-b, the iPhone app. It is now part of the separate Flutter project on System D.

## Bookings from Calendly and Zoho Bookings (v2.2-h)

- A booking made in Calendly or Zoho Bookings is saved as an appointment with the right customer, time and service. It uses the workspace's usual confirmation, change, cancel and reminder messages.
- Moving or cancelling it in the booking app moves or cancels the same appointment here, also when deliveries arrive twice or out of order.
- It cannot be rescheduled here. Staff can cancel it here if the booking app's cancel never arrived, which stops its reminders.
- Admins connect a booking app in **Appointments > Settings > Booking apps**. Switching a connection off stops new bookings only; saved ones still move and cancel.
- With the switch off, the card is hidden and the new addresses answer 404.

**Owner must do or decide**

- Release the worker with the same version before turning the switch on. An older worker would put Confirm, Reschedule and Cancel buttons in these reminders.
- Connect one real Calendly account (any plan) in an internal workspace, with a token that has `webhooks:write`, `scheduled_events:read` and `users:read`. Book, reschedule and cancel once.
- Do the same with one real Zoho Bookings account, and check that the start time arrives with its offset (such as `+05:30`). Without it the booking is not saved.
- Then set `EXTERNAL_BOOKINGS_ENABLED=true` on Bodhinox-Web.

**Known limits**

- Calendly's and Zoho's real payloads have not been tested with a live account.
- One workspace can receive the same Calendly bookings through one connection only; a second one is refused. Zoho Bookings gives us no account id, so the same Zoho scripts pasted for two connections would still save each booking twice.
- After a connection is removed, or while the switch is off, moves and cancels made in the booking app do not arrive. Staff must cancel those bookings here.
- Cancelling here does not cancel the booking in Calendly or Zoho Bookings.
- These bookings do not block our own appointment slots, so the same time can also be booked here.
- If a Calendly reschedule arrives before the booking it replaces while the connection is off or the plan is locked, the later time is not saved and the appointment can stay at the earlier time. Staff can cancel it.
- Zoho Bookings posts carry no order, so two reschedules delivered in the wrong order leave the earlier one's time.
- When a leftover appointment is retired after out-of-order moves, the customer gets no cancel message, but workspace automations and webhooks still see a cancelled event. The customer may also have received two confirmations.
- Do not go back to an older web or worker release while such appointments are open (see the deployment runbook).
