# Status page

Use this to tell customers about an outage, and when incident emails do not arrive. Behind `STATUS_PAGE_ENABLED` (v1.4-n).

## Post an incident

1. Platform > **Status page** (super admin, with a recent two-step check). Write the title, the parts affected, how bad it is, when it started and one plain message. Save the draft. Nothing is public yet.
2. Do not name customers, workspaces, suppliers' internal errors or our own systems. Everyone can read it, and it cannot be edited after publishing.
3. **Publish.** It shows on `/status` within 15 seconds on each web replica, and above the app for everyone who opens or returns to it.
4. Tick **Email subscribers** only for a real outage. It is off every time. The emails cannot be taken back.
5. Post an update when you know the cause, when the fix is in, and at least every hour while it is open. Post **Resolved** at the end. A resolved incident cannot be opened again: make a new one.

"Someone changed this incident in the meantime" means another admin posted first. Reload and read their post before you send yours.

## If the app itself is down

The page runs on the same web service and database. When the database does not answer, it shows the last copy it has and says so, or says that it cannot read the status. When the web service is down there is no page: tell customers another way ([incident-response.md](incident-response.md)), and post the incident with its real start time (up to 7 days back) afterwards.

## The automatic line

With no incident open, the page says "Our automatic checks see slower processing" when no worker has reported for 5 minutes or a job is more than 15 minutes overdue. See [delayed-jobs.md](delayed-jobs.md). It goes away by itself.

## Incident emails do not arrive

The console shows the counts for the last update of each incident.

| Count | Meaning | What to do |
|---|---|---|
| waiting | Not sent yet | Check the worker ([delayed-jobs.md](delayed-jobs.md)) and the mail server ([provider-outage.md](provider-outage.md)). Nothing is sent or used up while the mail server is away or slows us down. The job is tried 8 times, further apart each time. If the number still does not go down, the mail server was away too long: post another update, which tries again. |
| unclear | The line to the mail server broke during that send, so the email may have arrived | Nothing. It is never sent again. The run stops after one such email and the others wait for the retry. Post another update if it matters. |
| failed | The mail server refused that address three times | Nothing. The other addresses were not held up. |
| skipped | The page was off, email was not set up, the post was older than 24 hours, or a newer update of the same incident was emailed and replaced it | For a newer update: nothing, the subscriber gets that one. Otherwise fix the setting. Later posts are sent; this one is not. |

Someone who never got the confirmation email can ask again after ten minutes. The form answers the same for every address, so it never says whether an address is subscribed.

One network address can send the form 5 times an hour and 10 times a day, whatever the email address. "Too many requests" in a large office means that: the others subscribe from another network, or the next day.

## Remove a subscriber

Every email has an unsubscribe link that deletes the address. For a deletion request without the email, as the database owner: `DELETE FROM status_subscribers WHERE email = lower('<address>');`

## Turn it off

Unset `STATUS_PAGE_ENABLED` on web and worker. Waiting emails are marked skipped. Incidents and subscribers stay stored.
