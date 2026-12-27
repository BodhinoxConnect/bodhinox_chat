# Runbook: pilot of AI phone calls

For the first customers with AI phone calls (ca3-f): what must be true before one starts, what to look at every day and week, what the figures mean, and how to stop. How a line works is in [voice-line](voice-line.md), money in [voice-wallet](voice-wallet.md).

**Not checked with a real call or a real customer.** What is known only from the code or from the documents of a provider is marked "not checked".

Rules:

- Our staff never see or hear the words of a call. A person of the workspace opens the call and tells us what we need. Never ask for a recording, a transcript or a screenshot.
- Never put a phone number, a name or spoken words into a ticket, a chat, a log or a reason in the console.
- Nothing calls out yet ([why](voice-line.md#calls-the-ai-makes-ca3-c)). This page is about calls that come in.

## Before a pilot customer

Tick everything. One missing point means: not yet.

- [ ] The tests with our own line are done: both lists in ["To prove before `VOICE_LINES_ENABLED` goes on"](voice-line.md#to-prove-before-voice_lines_enabled-goes-on) and the table in [voice live line](../testing/voice-live-line.md).
- [ ] A native speaker has read the lists of each language this customer uses ([where](../testing/voice-live-line.md#lists-that-need-a-native-reader)).
- [ ] The owner's private note on whom to tell after a breach exists, and whoever is on duty knows where it is.
- [ ] The owner of the workspace has accepted the [calling terms](voice-line.md#the-calling-terms).
- [ ] The [question about the field of the business](voice-line.md#the-question-about-the-field-of-the-business) is answered with "No".
- [ ] Settings > AI phone calls: voice is on and, when calls are recorded, the recording notice is confirmed.
- [ ] The days for recordings and transcripts there are at least 14. With fewer, the words of a call can be gone before its weekly check (below).
- [ ] The calling balance covers the first month of the number and the calls of the first weeks ([voice-wallet](voice-wallet.md)).
- [ ] The number is connected and tested, and the message was heard ([the commands, in order](voice-line.md#the-commands-in-this-order)). A staff phone, if there is one, was tried too.
- [ ] After `activate`, one call to the number by our staff: the agent names the business and says that it is an AI assistant.
- [ ] No more calls, tried on this line **by voice and with key 9**: the caller hears that the number is on the list, and the page of the call says so. Then an admin takes the test number off the list.
- [ ] The customer knows the weekly check: which person does it (an owner or admin), and on which day.
- [ ] We have a contact person of the customer and a phone number for urgent cases. Keep both outside the repository.

## Every working day

| Look at | For |
|---|---|
| Console, Voice health > Calls | "Records complete up to" is fresh; calls we missed; not confirmed; disagrees ([what each means](voice-line.md#what-voice-health-means)) |
| Voice health > Lines | New requests, and requests that wait for us |
| Voice health > Complaints | Open ones, the oldest first ([below](#a-complaint)) |
| Billing reconciliation (billing or super admin) | New items about numbers and the balance |
| Logs of the voice service and of the web | `opt_out_lost` and `opt_out_no_number` ([below](#a-wish-for-no-more-calls-that-was-lost)) |

Nothing tells us of a new request, a complaint or an item by itself.

## Every week

1. **Monday or Tuesday, the customer:** Calling agent > Weekly check (`/calling-agent/check`).
2. **After that, we:** Voice health > Pilot, 14 days. Go through every "Target not met" with the customer, and note what was changed and when.
3. **Once a month, the owner:** compare the call length with Plivo's own bill, by hand. The app does not read bills.

**About the weekly check:**

- It shows up to 20 calls of the last finished week (Monday to Sunday, India time), chosen by chance and the same on every load: only answered phone calls that the phone company confirmed. In a week with fewer calls it shows all of them.
- **Do it early in the week.** Recordings and transcripts are deleted after the days that the workspace has set. With 7 days, the shortest choice, the words of last Monday's calls are gone on this Monday, and one more day goes with every day of waiting. The page shows the last date for each call. Without the words, only somebody who heard the call before can check it.
- On the next Monday the sheet shows the next week, and calls that were not checked stay unchecked.
- An owner or admin should do it: an agent sees only the calls they may open, so perhaps fewer than 20.
- Count what the person really heard. "There was nothing to do", and 0 details, leave the call out of that rate.
- A wrong answer is corrected with **Correct**; the last answer counts.
- It needs `VOICE_LINES_ENABLED` and `VOICE_AGENT_ENABLED`. With one of them off the page is not there.

## What the tab Pilot shows

Console, Voice health > Pilot, for super admins and support. Read-only, counts only. Per workspace and language, for the last 7, 14 or 28 times 24 hours; only answered phone calls that the phone company confirmed, never browser tests. It works also while `VOICE_LINES_ENABLED` is off, and says so.

**Take 14 days.** With 7 days the calls of last week's check drop out one by one during this week. Take 28 days when there are few calls.

| State | Means | Do |
|---|---|---|
| **Good** | The target is met, with at least 20 calls, details or wishes behind it | Nothing |
| **Target not met** | The target is missed, with at least 20 behind it. **For the opening, the do-not-call wish and complaints one single case is enough, however few calls there were** | The table below |
| **Too few** | Fewer than 20. It says nothing, good or bad | Wait, take 28 days, or ask the customer to finish the weekly check. "Do-not-call wish followed" needs 20 wishes, not 20 calls, so in a pilot it will nearly always stay here: that is normal |

| Figure | Target | Where it comes from | When the target is not met |
|---|---|---|---|
| Usual reply time | 1.0 s or less | The middle reply time of each call, then the middle of the calls. Not over all replies | Look since when, and at deployments of the voice service on that day. Tell a developer the workspace, the language and the days |
| Slow replies | 2.0 s or less | The time in which 95 of 100 replies of a call came, then the middle of the calls | The same |
| Opening said right | 100% | Weekly check: the agent named the business and said that it is an AI assistant | It can be one single call: look at that call with the customer the same day. If the agent did not say it, pause the line and tell a developer. If it was only ticked wrongly, the customer corrects the check |
| Tasks finished | 80%, Telugu 70% | Weekly check, without the calls that had nothing to do | Ask the customer what was not finished. Often a text or a choice is missing in the agent: the customer adds it |
| Details captured | 85%, Telugu 75% | Weekly check: details the agent had to ask for, and got | Look with the customer which detail is missed, and at the fields the agent listens for |
| Details written right | 95% | Weekly check: details stored without a person, and right | The customer turns automatic writing off for this agent, so that every detail waits for approval, and corrects the wrong ones |
| Do-not-call wish followed | 100% | Weekly check, in the same call. Beside it: how many entries came on the list by voice and by key 9, in all calls | It can be one single call: look at that call with the customer **the same day**. The number goes on the list first (**Do not call this number** on the page of the call), then tell a developer the language and the time |
| Call length against the phone company | 3% apart or less | Our seconds against Plivo's, only for calls whose length **both** sides know; "Too few" counts these calls. The row also says how many lengths are missing on each side | Voice health > Calls: "Disagrees" and "duration gap" ([voice-line](voice-line.md#what-voice-health-means)). Many missing lengths on Plivo's side: is "Records complete up to" fresh? Many on ours: look at the voice service |
| Complaints from the phone company or an authority | None | Every complaint from them that was received in the period, recorded by the customer or by us, also a closed one and one that was not about our calls. All languages together | [A complaint](#a-complaint), the part about an operator or an authority. "Good" needs 20 calls of the workspace |

- Every language but Telugu has the targets of Hindi and English. A call counts under the one language stored with it, also when the caller changed language.
- Figures from the weekly check count under the day of the call, not the day of the check. Only checked calls are in them: the row "Opening said right" shows how many.
- "Do-not-call wishes without a counted call" are entries whose call was deleted, erased, not confirmed or begun before the period.
- **After a restore of the database or a bulk load, run `ANALYZE;` on it once**, as its owner. Without it this tab can be very slow.

## Stop

Choose the smallest one that helps. When in doubt, take the bigger one. No stop deletes stored calls; only the last one can lose the end of a call that is running.

| What | How | Running calls | New callers |
|---|---|---|---|
| One line | `pause --account <workspace id> --line <line id>` ([the command](voice-line.md#the-command)) | Go on, 15 minutes at most | The message, or the tested staff phone rings |
| One workspace | `pause` for each of its lines; `list --account <workspace id>` shows them. **Quicker, by the customer:** an admin turns voice off in Settings > AI phone calls. That stops its browser tests too | The same | The same |
| Only the calls the AI makes (ca3-c, none yet) | `VOICE_DIALING_PAUSED=true` on Bodhinox-Worker, once it has restarted ([more](voice-line.md#to-stop-all-dialling-at-once)) | Go on. A phone that rings goes on ringing, 45 seconds at most | Nothing changes for them |
| All AI calls | Remove `VOICE_AGENT_ENABLED` on Bodhinox-Web first: that one stops new calls, once the new deployment runs. Then on Bodhinox-Worker | Go on, end by themselves, are stored and settled. A call whose agent crashes meanwhile ends | The message or the staff phone, **as long as `VOICE_LINES_ENABLED` stays on**. Leave it on |
| Everything now, running calls too | Turn `VOICE_AGENT_ENABLED` off as above, then the owner stops the voice service in LiveKit Cloud | Should be cut. **Not checked**, and neither is the way to stop it: try both once in the LiveKit test project and write the steps here. A new deployment or a rollback is **not** a stop: running calls get up to an hour | Nothing answers, no message either: the voice service speaks it. We expect busy (not checked) |

- What new callers hear also depends on the workspace: with too little money, without the plan feature or with a billing suspension it is always the message; suspended by an admin or being deleted, nothing ([voice-line](voice-line.md#what-callers-hear-when-the-ai-cannot-answer)). On one line more than 10 messages a minute are not spoken, on all lines together 30; the callers after that hear nothing.
- With `VOICE_LINES_ENABLED` off, a stopped line is not answered at all.
- `AI_ENABLED` also stops new AI calls, but every other AI feature of the app too. Do not use it for this.
- **While `VOICE_AGENT_ENABLED` is off, customers cannot open** their calls, the do-not-call list, complaints or the weekly check. Voice health with all its tabs works, so we can still record a complaint and put its number on the list. An admin can still delete a call ([how](data-requests.md)).
- A pause does not stop the monthly price of the number.

**After every stop:**

1. Call the line yourself: the agent must not answer. Then look whether calls are still running.
2. Note the time, what you stopped and why. Tell the customer in plain words what their callers hear now.
3. In Voice health look at "Calls we missed, other" too: after a pause or a change of a switch, missed calls are counted there ([why](voice-line.md#pausing)).

**Start again** only when the reason is gone. A paused line: both outside tests, the message and `activate`, as in [Pausing](voice-line.md#pausing); for a customer the calling terms must be accepted in the version of today. The switch: worker first, then web, then one call to our own line. Voice turned off by the customer: they turn it on again.

## A complaint

**The same day:**

1. **Record it**, if it is not there yet: Voice health > Complaints, or the customer in Settings > AI phone calls or on the page of the call ([both ways](voice-line.md#complaints)).
2. **The number goes on the do-not-call list** when the person wants no more calls. It is put there by itself when we record the complaint with the number, or when the customer records an unwanted call on the page of the call. In Settings nothing is added: the admin types the number into the list.
3. **Look at the call with the customer:** they open it, we ask. What did the agent say, was there a wish, was it followed?
4. **Answer the person.** Normally the customer does it, as it is their caller. Say what was done, and promise nothing that is not true yet.
5. **Close it** with a result: solved, not about our calls, or not true. This is final.

**From a phone company or an authority:**

- Tell the owner at once, by phone. The owner answers them, nobody else.
- Pause the line if the same can happen again.
- Record it with this source. It shows in the tab Pilot at once, also after it was closed.
- Delete nothing that belongs to it.

## A breach

Words, audio or phone numbers of calls were seen by somebody who may not see them, or a key was stolen.

1. **Stop what leaks.** A person's access: end it and their sessions. The calls themselves, or you do not know: stop all AI calls (above). A key: step 2 at once.
2. **Change the keys** it can concern. For the first two rows follow [token revocation](token-revocation.md); the owner types every new value.

   | Key | Where |
   |---|---|
   | `VOICE_INTERNAL_SECRET`, `VOICE_INTERNAL_SECRET_NEXT` | Web, voice service. After a theft turn `VOICE_AGENT_ENABLED` off on web first |
   | `SARVAM_API_KEY` and the LiveKit keys of the voice service | Voice service |
   | `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (a pair of its own for each) | Web, worker |
   | `PLIVO_AUTH_TOKEN` | Worker, and web if the webhook is used |
   | The user name and password between Plivo and LiveKit, for calls in and for calls out | Both consoles. For calls in, afterwards both outside tests again |
   | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Web and worker. They open every file of the app, not only recordings |

3. **Tell the owner at once**, by phone, also at night and also when it is only a suspicion.
4. **Delete nothing:** keep the audit rows, the logs and the calls. Copy logs that would run out.
5. **List the workspaces and the times**, with read-only queries that select ids and times only. The audit log of a workspace names who opened what: `voice.transcript.viewed`, `voice.recording.played` and `voice.capture.viewed`, one row for each member, call and action in 5 minutes. It does not show somebody who read the storage or the database directly.
6. Go on as **SEV1** with [incident response](incident-response.md).
7. **Who must be told, and by when: the owner decides, see the owner's private note.**

After a stolen voice service secret also look for invented calls: [Repair](voice-line.md#repair).

## A wish for no more calls that was lost

It can be lost in four ways. In each one the number is added by hand, on the same day.

| How we learn of it | Do |
|---|---|
| `opt_out_lost` in the log of the voice service, or `opt_out_no_number` in the log of the web | [The steps in voice-line](voice-line.md#the-do-not-call-list), "When a wish was not stored" |
| The weekly check says "Yes, but the agent did not act on it" | The person who checked uses **Do not call this number** on the page of the call |
| The person told the customer in another way: in a message, by email, in the shop | An admin types the number into the list, with `+` and the country code. The opt-out from WhatsApp messages puts nothing on this list |
| The person told us | Record it as a complaint with the number. After that only we can take it off again |

Then look at the list: the number is there. When its contact was erased, it counts but is not shown.
