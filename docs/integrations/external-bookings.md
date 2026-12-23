# Bookings from Calendly, Zoho Bookings and other booking apps

> Off by default: `EXTERNAL_BOOKINGS_ENABLED` on Bodhinox-Web ([feature flags](../release/feature-flags.md)).

A booking made in Calendly or Zoho Bookings is saved under **Appointments** with the confirmation, change, cancel and
reminder messages set there. It is read-only here: reschedule or cancel it in the booking app and the change arrives on its
own. Staff can still mark it completed or no-show, and can cancel it here when the cancel made in the booking app never
arrived (for example after the connection was removed). Cancelling here does not cancel it in the booking app.

Before you start: add one service and one location under Appointments, choose the message templates in Appointments >
Settings (customers who have not written in the last 24 hours only get an approved template), and ask for a phone number
with country code in the booking form. Without a usable number the booking is saved, and nobody is messaged.

## Calendly

1. Webhooks work on every Calendly plan, including Free. In Calendly open **Integrations & apps > API & webhooks** and create a personal
   access token with the scopes `webhooks:write`, `scheduled_events:read` and `users:read`.
2. In Bodhinox open **Appointments > Settings > Booking apps > Connect a booking app**, choose Calendly, the service and the
   location, paste the token and connect. The token is used once and is not saved.
3. A token of an organization owner or admin brings the bookings of the whole organization. Any other token brings only that
   member's bookings; the card says so.
4. Bookings can come in through one connection only. A second connection for the same organization is refused, also when
   the first is switched off, unless both are single members and not the same one. Only to widen from one member to the
   organization must the old connection be removed first. Another workspace may connect the same Calendly account; it then
   saves the bookings and messages the customers on its own.

The phone number is taken from Calendly's text reminder number, else from the first answered question that mentions a phone,
mobile or WhatsApp number. To use one exact question, write its text in **Phone number question**.

Switching a connection off stops new bookings; the ones already saved still move and cancel. Removing it stops both: check
the saved bookings and cancel here what was cancelled there. Calendly deletes its side by itself after its next delivery.

## Changing the service or location

Edit the connection; do not remove it. New bookings use the new service and location. The card has no edit button
yet: an admin's `PATCH /api/appointments/external-connections/<id>` with `service_id` or `location_id` does it.

Remove a connection only when it is no longer used, or when it must be made anew: its address leaked, Calendly switched
its subscription off, or a Calendly connection is widened as above. Removing it drops the ids of its bookings, so later changes and cancels no longer reach those appointments, also
after connecting the same app again.

## Zoho Bookings

**To confirm with a real account:** the exact Deluge syntax below and the format of the times. A time without an offset
(such as `+05:30`) is not saved, so that no customer is told a wrong time.

1. In **Booking apps** choose Zoho Bookings and connect. The address and three scripts are shown once: copy them.
2. In Zoho Bookings create three custom functions, for a booked, a rescheduled and a cancelled appointment, and paste one
   script into each:

```
payload = Map();
payload.put("event","booked");
payload.put("booking",bookingInfo);
invokeurl
[
  url :"<the address>"
  type :POST
  parameters:payload.toString()
  headers:{"Content-Type":"application/json"}
];
```

The address is the only key: anyone who has it can add bookings. If it leaks, remove the connection and connect again. Paste
one address only: two connections that receive the same booking save it twice and message the customer twice. To
use a custom field for the phone number, write its name in **Phone number question**.

## DaySchedule and other booking apps

There is no appointment for these, but a confirmation can be sent through an
[incoming webhook link](../architecture/bodhinox-functionality.md): Settings > Integrations > Incoming webhook links, action
**Send a template**, with the booking app's phone, name, date and time fields mapped to the template. Give the app that link
as its webhook for new bookings.

## What the card's problems mean

| Shown | What to do |
| --- | --- |
| No phone number, or it could not be read | Ask for the number with country code, set the question, or set a default country code |
| No exact start time | Zoho: check that the time carries an offset |
| Longer than 8 hours | Such bookings are not saved |
| Event we do not know | Zoho: the script's event must be `booked`, `rescheduled` or `cancelled` |
| No room for more contacts, or appointments not in the plan | Change the plan |
| Service or location no longer exists | [Edit the connection](#changing-the-service-or-location) to use another service or location |
