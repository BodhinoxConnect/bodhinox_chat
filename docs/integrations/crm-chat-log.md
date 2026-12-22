# CRM chat notes (v2.1-i)

Behind `CRM_CHAT_LOG_ENABLED` (exactly `true`, on web and worker; off by default). While it is on, an admin sees two switches on each
connected CRM card in Settings > Integrations. Both start off for every connection, and turning one on asks for confirmation first.

## What is sent

- **Log chats when resolved:** when a chat is resolved (by a person, the API, auto-resolve or the worker), one note is added to the CRM
  record the contact is already linked to. It holds a header (channel and time range, UTC), one line per message
  (`[YYYY-MM-DD HH:MM] Customer|Team|AI|Bot: text`) and a link to the chat in the inbox.
  - Only the lines since the previous chat note of the same chat that the CRM took are sent: one that is done, or whose send was
    accepted while the worker stopped before marking it done. A note still waiting for a retry (rate limit, outage) or with an unclear
    outcome is not a starting point: the next note also holds its lines, and that earlier note
    then sends nothing when it is retried or sent again, so no line is lost or repeated. (If an unclear note did arrive and an admin
    marks it "It was sent", its lines appear in both notes.) Resolving again with no new message sends nothing, also months later:
    the sync log row (kept 90 days) is checked, not only the job.
  - A line break inside a message or the summary becomes a space, so every line of a note starts with its fixed label.
  - Replies that were never delivered (failed) are left out.
  - Text only. Photos, files, voice notes and other media appear as a `[type]` marker, never as a link.
  - Staff replies all show as "Team". Internal notes are never read.
  - At most 200 messages and 12,000 characters; the oldest lines go first, and the note then starts with "(earlier messages left out)".
    A shortened note never starts between messages of the same second: the rest of that second is left out too, so Try again on an
    earlier failed note sends exactly the lines that are missing.
  - Labels in the note are fixed English.
- **Send AI hand-over summaries:** when the AI hands a chat to the team, one note with its summary (at most 12,000 characters) and the link.
  The chat keeps only its newest summary and jobs hold ids only, so when the chat was handed over again before an older summary job ran,
  that older job sends nothing ("Nothing new") and the newer hand-over's job sends the newer summary, once. The newer job is found by
  its key (the queued job, or its sync log row), never by scanning the job table.

## What is never sent

- Chats of contacts who are not linked to a record of that CRM. Nobody is looked up or created at this point; a "possible" match is never used.
- Chats in Spam, chats without messages, contacts who opted out, and erased contacts.
- Replies that failed to send: the CRM never shows a reply the customer did not get.
- Message text never goes into a log line, a job payload, an error or the sync log. Jobs hold ids only.

## Sync log and Send again

Each note is one row in the CRM sync log (kinds "Chat log" and "AI summary"). The row's link opens the person in the CRM.

- **Not linked:** the contact was not linked when the job ran. Link the contact, then use **Try again**.
- **Nothing new:** there was no text to send (or the summary was cleared), or a later note of the same chat already holds these lines
  (Try again on an older failed row then sends nothing, or only its lines that the later note left out for length).
- **Unclear outcome** (a timeout or a 5xx): the note may have arrived. Nothing is re-sent on its own. In Needs review choose
  **It was sent** (the row becomes done) or **Send again** (exactly one more note); **Try again** in the log does the same.
- **Refused** (a 4xx): the row fails with its reason and **Try again** sends once more. Rate limits and outages are retried a few times first.

## Owner actions before switching on

- A line in the privacy policy, terms and DPA that message text goes to the connected CRM when an admin turns this on.
- The live checks per CRM in `docs/deployment/railway.md`.
- Confirm that a contact who opted out of marketing should also get no chat notes in the CRM (built that way, the conservative choice).
- Erasing a contact in Bodhinox does not remove notes already added to the CRM record: delete them in the CRM too. Say so in the
  privacy policy and DPA, and in the support answer to erasure requests.

See also `docs/integrations/crm-call-log.md` (v2.1-j): WhatsApp calls as call activities on the same linked record.
