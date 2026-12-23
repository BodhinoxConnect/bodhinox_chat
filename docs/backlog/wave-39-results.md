# Wave 39 results

One batch, off by default. Eight additive migrations, `20270318100000` to `20270318100700`.

| Batch | What it gives | Switch |
|---|---|---|
| v2.2-g | Each team member's own Google Calendar works with Bookings | `GOOGLE_CALENDAR_ENABLED` on Bodhinox-Worker first, then Bodhinox-Web (new, exactly `true`) |

It also needs `GOOGLE_CALENDAR_CLIENT_ID` and `GOOGLE_CALENDAR_CLIENT_SECRET` on both services. `GOOGLE_CALENDAR_REDIRECT_URI` is optional.

## Google Calendar for Bookings (v2.2-g)

- Each team member connects their own Google Calendar under **Appointments > Team**. Times they are busy there are not offered or booked, as far ahead as the workspace takes bookings (up to 365 days).
- Their appointments appear in that calendar as one event each, and follow reschedules, cancels, a change of practitioner, and a practitioner being linked to another member.
- Customer names and phone numbers are never sent to Google.
- If Google cannot be read, the booking still goes ahead and the practitioner gets one **Check calendar** task (one a day while the connection needs attention).
- Connecting again removes events left over from cancelled appointments, so those times are offered again.
- Any member, viewers included, can remove their own connection.
- With the switch off and no client id set, the card is hidden and no calendar query or job runs.

**Fixed while joining the wave**

- The worker did not pass on the mark that asks for leftover events to be removed, so connecting again would have left the events of cancelled appointments in Google. It does now, with a test through the worker's own job handler.
- Migration `20270318100600` lacked the note the migration check asks for. Only a comment was added.

**Fixed after review**

- Disconnecting, changing the Google account or unticking a permission no longer ends the same Google account's connection elsewhere: the grant is revoked only when no other connection uses it (migration `20270318100700`).
- A plan without appointments shows no Connect button and is refused before Google; a grant that could not be saved is given back.
- A cancel right after a create without an answer looks again before trusting that the event is missing, and a change that failed on all five attempts is tried again after 1, 6 and 24 hours.
- Writing an event no longer hides the other saved Google busy times until the next read.
- A booking for any practitioner re-reads at most 10 calendars and pauses for a minute after a failed read, like a slot list.
- The card shows its notes in full and is up to date as soon as a practitioner is linked.

**Owner must do or decide**

- In Google Cloud: enable the Google Calendar API, create a separate OAuth client (not the Google Sheets one), register the redirect address, add the two calendar permissions and send the app for Google's verification.
- Run the five-point live test in `docs/deployment/railway.md` in an internal workspace before turning the switch on for customers.
- After verification and the live test, set the variables on Bodhinox-Worker first, then on Bodhinox-Web.
- If the switch is ever turned off and on again, ask connected members to choose Disconnect and then Connect.
- Decide whether to close this gap: at database level the app role can read colleagues' Google email and busy times within the same workspace. No route shows them. Closing it needs a design change.

**Known limits**

- Google was always a fake in the tests. Its real answers, for example when changing a deleted event, must be confirmed in the live test.
- The AI reply context does not refresh Google first, so it may suggest a time that the booking then refuses.
- Only the main Google calendar is read. Outlook is not included.
- Connecting or relinking brings at most 1,000 coming appointments up to date: the first 50 at once, then one a second.
- If an appointment moves to another practitioner while the first member is disconnected or Google has withdrawn access, the old event stays in that member's calendar and must be deleted by hand.
- After a rollback, the card for removing a connection shows only while `GOOGLE_CALENDAR_CLIENT_ID` stays set.
- Bookings from Calendly and Zoho get no calendar events.
