# Runbook: AI calling lines

For Bodhinox's own line (ca1-d) and for the lines of customers (ca3-b), with the calling terms, the do-not-call list and complaints (ca3-d1), and for the calls the AI makes (ca3-c, nobody can be phoned yet). It covers connecting, activating, pausing and removing a line, giving a number back, what Voice health tells you, and what to do when a call is not confirmed.

**A customer's line:** go to [A line for a customer](#a-line-for-a-customer-ca3-b). The parts before it are about our own line; steps 7 and 8 and the refusals of `activate` are the same for both.

Rules:

- The owner types every password into Plivo and LiveKit. The app, the voice service and Claude never see them.
- **No line goes live before both outside tests (steps 7 and 8) have passed.** The `activate` command asks for their times and refuses times older than 24 hours.
- After any change to a trunk for calls in, do steps 7 and 8 again.
- Never put a phone number, a password or a token in a ticket, a chat or a log.

## The command

Run it on the worker (Railway shell of Bodhinox-Worker). It uses the worker's own database role.

```
npx tsx src/lib/voice/line-cli.ts list     --account <workspace id>
npx tsx src/lib/voice/line-cli.ts add      --account <workspace id> --label "Front desk" --number +91XXXXXXXXXX --trunk <LiveKit trunk id>
npx tsx src/lib/voice/line-cli.ts activate --account <workspace id> --line <line id> --agent <agent id> --direct-sip-refused-at <time> --call-rang-at <time>
npx tsx src/lib/voice/line-cli.ts pause    --account <workspace id> --line <line id>
npx tsx src/lib/voice/line-cli.ts remove   --account <workspace id> --line <line id>
```

Times need a zone, for example `2027-03-20T15:04+05:30`. The command prints the name of the workspace (check it), line ids and the last four digits, never the whole number. Exit code 0 is done, 1 refused or failed, 2 wrong use.

`add` refuses a trunk id that is not `ST_` followed by letters or digits (`invalid_trunk`) and stores nothing. Copy the id from LiveKit. While `VOICE_LINES_ENABLED` is on, `add --label` also asks Plivo and takes only a number of our main account, and `activate` checks a line of our own in the same way again, also after a pause (see [Our own line](#our-own-line)).

`activate` refuses unless all of this is true:

| Refusal | Needed |
|---|---|
| `invalid_test_times` | Both outside tests are done and less than 24 hours old |
| `line_not_found`, `wrong_status` | The line is in this workspace and is `pending` or `paused` |
| `no_trunk` | The line has a LiveKit trunk id |
| `plan_limit` | The plan has the `voice_agent` feature |
| `voice_off` | Voice is on in the workspace's settings |
| `agent_not_ready` | The agent is in this workspace, and it and its voice are switched on |
| `no_unanswered_record` | Plivo's call record of an unanswered call on this line, from the last 24 hours, has arrived. This proves that we read Plivo's records and that the number has the right form |
| `answered_elsewhere` | No record of the last 24 hours shows a call on this line that was answered, but not by our agent, and none is still being checked (up to 15 minutes after the call). If one was answered elsewhere, check in Plivo what the number is connected to, correct it, and activate when that call is more than 24 hours old, with new outside tests. On a line of our own, `remove` and `add` of the same number skip this wait, but the new line still needs both outside tests. **Never do that with a customer's line** (see [Removing](#removing)) |

Every step leaves an audit row without the number: `voice.line.created`, `voice.line.activated` (with the two test times), `voice.line.paused`, `voice.line.outbound_trunk_changed` (from `trunk-out`) and `voice.line.removed`. `via: operator_command` in it shows that this command made it.

## Connecting the line

The deploy order around these steps is in `docs/deployment/railway.md`, "Line and call status (ca1-d)".

| # | Who | Step |
|---|---|---|
| 1 | Owner | Plivo: number rented, KYC done, balance above the alert level |
| 2 | Owner | LiveKit: one inbound trunk whose `numbers` holds **only this number**, with `auth_username` and `auth_password`, `ringing_timeout` 20 s and `max_call_duration` 960 s. Before the first forward test also `media_timeout` 40 s, in any case above 25 s: while a staff phone rings there can be no sound, and LiveKit's default ends the call after 15 s without sound. A callee dispatch rule with `randomize: true` (**one room for each call**: the voice service may end the room after a message, and that must never end another call) and the agent's name |
| 3 | Owner | Plivo: the same user name and password on the origination address, with authentication **on**. India address (LiveKit region pinning). Encrypted transport (`;transport=tls`) if LiveKit accepts it from Plivo: not tested yet |
| 4 | Owner | Plivo: number linked to that trunk. No fallback for our own line |
| 5 | Platform admin | Console, Bodhinox's workspace: feature `voice_agent` on, limits **`voice_lines: 1` and `voice_minutes_included: 0`**. Set both: a missing line limit means unlimited. Do this before `add`, which checks the plan |
| 6 | Operator | `add`. The line is `pending`, so the app refuses every call |
| 7 | Operator | **Outside test 1.** From a computer outside our network, place a direct SIP call to our LiveKit address with our number and no password. It must be refused. Repeat with a wrong password. Write down the time |
| 8 | Operator | **Outside test 2.** Make a normal phone call to the number. It must never be answered, and LiveKit's call log must show it on the right trunk. Write down the time and what the caller hears; we expect ringing, then busy. The voice service must be deployed for this |
| 9 | Owner | `VOICE_AGENT_ENABLED=true` on the worker, then on the web, then the web build with the ca1-e values |
| 10 | Workspace admin | Settings > AI phone calls: voice on, recording notice confirmed. The "Phone calls" tab of the AI agent: voice on. Browser test calls, deleting one included |
| 11 | Operator | When Plivo's record of step 8 is there, `activate`, at most 24 hours after steps 7 and 8. Otherwise repeat both |
| 12 | Owner and operator | Ten real calls: some hung up early, one not answered. Ten rows, right ends, all confirmed, no code 4590 |

`allowed_addresses` on the LiveKit trunk can be a second lock. On some older LiveKit projects it is saved but **not enforced** until LiveKit support turns it on; the dashboard shows a warning. Plivo publishes two lists of addresses that do not agree: ask Plivo which one is right, and allow all regions, because calls can move in a disruption. The password stays the main lock.

## Pausing

`pause` refuses new calls with `line_paused`; running calls go on. With `VOICE_LINES_ENABLED` on, callers hear the message, or the tested staff phone rings. It works whatever the plan or the settings say. To start again, repeat steps 7 and 8 and use `activate`. With the switch on, the paused line answers with the message, so in step 8 hearing the message is right; only the agent must not answer.

Voice health decides whether a missed call was expected from the line's status and the `VOICE_AGENT_ENABLED` switch **at the moment the record is processed**, some minutes after the call. So after pausing a line or changing the switch, look at "Calls we missed, other" too.

To stop all AI calls, turn `VOICE_AGENT_ENABLED` off. Running calls still end and settle.

## Removing

Use this for a line of our own that was added with a wrong number or trunk, and for any line that is no longer used.

**Never remove a customer's line only to skip a wait or to correct a trunk: use `trunk`** ([The commands](#the-commands-in-this-order)). A connected request whose line was removed is not used again: the customer must ask again, and the new line pays its first month anew.

1. An active line first: `pause`, and wait until its running calls have ended.
2. `remove`. It takes only a `pending` or `paused` line (`wrong_status` otherwise) without a running call (`calls_running`), whatever the plan or the settings say.
3. The number, the trunk and the line's place in the plan are free at once: `add` can use them again, for a customer only with a new approved request. The new line starts as `pending` and needs both outside tests.

The calls of a removed line stay. There is no undo: add the line again. Removing changes nothing at Plivo or LiveKit; when the number is no longer used, the owner also removes it from the trunk there. `remove` also opens a staff item, except for a line of our own while `VOICE_LINES_ENABLED` is off (see [Giving a number back](#giving-a-number-back)).

## A line for a customer (ca3-b)

**Not checked with a real call or a real Plivo account.** The app only reads from Plivo. A person does everything that rents, pays or gives back.

**Every working day:** look at Voice health > Lines for new requests (nothing else tells us of them), at Voice health > Complaints for open ones, and at Billing reconciliation for new items about numbers. The whole list for a pilot customer, and how to stop calls: [voice-pilot](voice-pilot.md).

### Who does what

| # | Who | Step |
|---|---|---|
| 1 | Customer | Settings > AI phone calls: asks for a number and answers the [question about the field of the business](#the-question-about-the-field-of-the-business). Needs the plan feature `voice_agent` and room under `voice_lines`. The owner of the workspace also accepts the [calling terms](#the-calling-terms) there, at the latest before `activate` |
| 2 | Staff | Console, Voice health > Lines: put the request to **checking**. Get the customer's document outside the app; it is never stored here |
| 3 | Owner | Plivo: one sub-account and one application for this workspace |
| 4 | Staff | Console: **link** both ids. The app then reads the state every hour. Accepted: the request becomes **approved**. Rejected: it becomes **needs customer**; choose the reason, so that the customer can read it |
| 5 | Owner | Only when the page says **approved** and the application is accepted, and the workspace is not being deleted: rent the number in the customer's sub-account. Trunk in LiveKit and Plivo as steps 2 to 4 of "Connecting the line", one trunk for each number |
| 6 | Operator | The commands below |

- Put a rejected request back to **checking** only after the application was sent again at Plivo, or a new one is linked. Otherwise the next hour moves it back.
- **A wrong link:** change or undo it in the console, at the request or the line. The page holds 200 requests, open ones first, then the newest closed ones. To undo a link of a workspace without a line whose request is older than that, a person with database access runs the function of the console, which writes the same platform log: `SELECT crm_platform_voice_provider_link('<workspace id>', NULL, NULL, '<staff email>', '<reason, at least 10 characters>');`. Never change the tables by hand.
- Two people who link one workspace at the same time: the last one wins, and both are in the platform log.
- **Filing for calls out:** a super admin records it at the line. Calls that come in do not ask for it. Nothing calls out yet.

### The commands, in this order

Run them on the worker, with the worker's own variables. `VOICE_LINES_ENABLED`, `VOICE_WALLET_ENABLED` and `VOICE_AGENT_ENABLED` must be on there, and both Plivo variables set.

| # | Command | When |
|---|---|---|
| 1 | `add --account <id> --request <request id> --number +91XXXXXXXXXX --trunk <LiveKit trunk id>` | The request is approved, the number is rented in the customer's sub-account, the trunk is made. The label comes from the request. The line is `pending`: every call is refused |
| 2 | `connect --account <id> --line <line id> --direct-sip-refused-at <time> --call-rang-at <time>` | Both outside tests (steps 7 and 8 above) are done and Plivo's record of the unanswered call has been read. The line is `paused`: callers hear the message |
| 3 | No command: **call the number and listen to the message** | Write down the time |
| 4 | Optional: `allow-forward --account <id> --line <line id> --number +91XXXXXXXXXX --answered-at <time>` | The customer has chosen this staff phone, and staff **called that phone directly** and somebody answered. Then call the line again: the staff phone must ring. If it does not: `stop-forward --account <id> --line <line id>` |
| 5 | `activate --account <id> --line <line id> --agent <agent id> --direct-sip-refused-at <time> --call-rang-at <time> --fallback-heard-at <time>` | At most 24 hours after the tests, and about 10 minutes after the **last** test call, one of step 4 too: Plivo's record of it must have been read (until then `answered_elsewhere` or `no_unanswered_record`). **The owner has accepted the calling terms, and the calling balance covers the first month.** It takes the month and says so. When it says that the owner has asked to give the number back, ask them first |

- To stop: `pause`. To start again: step 3 and `activate`. A paused line of a customer needs the calling terms in the version that counts at that moment. On a paused line the test call is answered with the message, so `--call-rang-at` and `--fallback-heard-at` may be the same call.
- **Another trunk:** `pause`, then `trunk --account <id> --line <line id> --trunk <LiveKit trunk id>`, then from step 2. The number, the calls and the paid month stay. As proof, only tests, Plivo's record of the unanswered call and message calls that **began after** the change count. But a call that was answered elsewhere, also one on the old trunk, blocks `connect` and `activate` (`answered_elsewhere`) until it is 24 hours old: waiting 15 minutes is not enough. A new password on the same trunk needs no command, but both outside tests again.
- `add` can be run again with the same request, number and trunk: it finds the line it made before and says what that line does now.
- The label form of `add` is for our own line only. It is refused (`request_needed`) for a workspace that asked for a number or is linked at Plivo: see [Our own line](#our-own-line). Only with `VOICE_LINES_ENABLED` on does it ask Plivo whose number it is: always run it where the switch is on. With the switch on and no Plivo variables (as on staging), no line can be added at all, not even our own (`provider_not_checked`).
- While a workspace is being deleted, `add`, `connect` and `activate` are refused. `pause`, `stop-forward`, `remove`, `trunk` and `allow-forward` work.

| Refusal | Do |
|---|---|
| `kyc_not_accepted`, `link_changed` | Look at the application and the link in the console, then run the command again |
| `number_not_in_subaccount` | Plivo does not have this number in the sub-account of this workspace. Check number, sub-account and link. Never go on |
| `number_not_in_main_account` | From `add --label`, or from `activate` of a line that was added so: the number is not in our main account. It is a customer's: the same steps as for `request_needed` |
| `request_needed` | From `add --label`, or from `activate` of a line that was added so: this workspace is a customer. Add the number with `--request`. If the line is there already: `remove` it, the customer asks for a number, and when that request is approved, `add --request` with the same number |
| `terms_not_ready` | `VOICE_TERMS_VERSION` is missing or mistyped where the command runs, or the text is not in that build. See [The calling terms](#the-calling-terms). Nothing was charged |
| `terms_not_accepted` | Ask the owner of the workspace to accept the terms in Settings > AI phone calls, then run `activate` again. Nothing was charged |
| `sector_not_answered` | The request is from before the question about the field of the business. See [there](#the-question-about-the-field-of-the-business). Nothing was charged |
| `workspace_closing` | The workspace is being deleted. Do not go on; see [Giving a number back](#giving-a-number-back) |
| `provider_not_checked` | Plivo gave no clear answer, or its variables are missing where the command runs. Nothing was changed. Try again later. With `VOICE_LINES_ENABLED` on and Plivo not reachable, no line can be added or activated, our own ones too, also after a pause. So do not pause a line only to try something |
| `not_connected`, `no_fallback_test` | Do step 2, or call the paused line and give that time (within 10 minutes) |
| `tests_before_trunk_change` | The trunk was changed after a test began: test again. `no_unanswered_record` and `no_fallback_test` can mean the same |
| `forward_number_changed`, `forward_to_our_line` | The customer has set another staff phone, or it is one of our own lines |
| `rent_unpaid` | The calling balance does not cover the month: the customer must add money first |
| `lines_off`, `wallet_off` | The switch is off where the command runs. Without it the line would pay nothing |

### What callers hear when the AI cannot answer

A message, or the staff phone rings. The staff phone rings only when it is the very number we tested, and never when money, the plan or a suspension is the reason: then callers hear the message, also with a billing suspension. They get nothing, so the call is not answered, only when an admin has suspended the workspace or it is being deleted.

`voice_calls.fallback` says `message` or `forward`. That means **tried**. The app never learns whether the staff phone answered, so never tell a customer that a call was forwarded.

Words in the log of the voice service (LiveKit), never with a number:

| Word | Meaning |
|---|---|
| `fallback_played` | The message was spoken to its end |
| `transferred` | The staff phone took the call |
| `transfer_failed` | Busy, not answered or refused. The caller hears the message |
| `transfer_no_time` | Too little time was left to let it ring. The caller hears the message |
| `transfer_not_possible`, `transfer_domain_wrong` | `VOICE_SIP_TRANSFER_DOMAIN` is missing or wrong, or an agent crashed in this call. The caller hears the message |
| `fallback_over` with `caller_gone` | Normal. The caller hung up, or the staff phone took the call and the caller left the room before LiveKit's answer. Without `transferred` nobody knows which |
| `fallback_cut` with `too_long` | A fault: the time was over before the end. Report it |
| `other_agent_waited_for`, `message_no_time` | An agent crashed in this call, and the service waited for it to go. With the second word there was no time left for the message |
| `fallback_failed`, `fallback_unusable`, `line_failed` | A fault: the message or its sound could not be made. The missed call and the task for staff are there all the same. Report it |

Message and forward are also calls that Plivo calls "answered". That is right and shows as matched. After a crash of an agent the times can add up to more than Plivo's record explains; then the call shows as "Disagrees".

To stop every forward at once: remove `VOICE_SIP_TRANSFER_DOMAIN` at the voice service and restart it. For one line: `stop-forward`.

### Giving a number back

**Before giving a number back, check that no live line uses it.** The text of an open item is corrected only by the next daily check, so it can be up to a day old.

1. The owner of the workspace asks for it in the app. Within about an hour the item `release_asked` opens. The line works on until we act, **and so does its monthly price**; the owner can take the wish back until then. Confirm it with the owner before the next step.
2. `pause`, wait until the calls have ended, `remove`. This closes the `release_asked` item; the item of the removal takes its place.
3. Plivo: unlink the number from the trunk, then give it back. This cannot be undone.
4. LiveKit: delete the trunk, and the outbound one when the line has one.
5. Console: resolve the item of the removal. With a later daily check a `not_found` item comes: look in Plivo that the number is really gone, then resolve that one too. **Until then the number never counts as given back.**

`remove` itself gives nothing back. It opens the item **Phone number to check or give back at Plivo** (Console > Billing reconciliation; permission billing, so support does not see it). The item says where the number is.

| Reason in the item | Meaning | Do |
|---|---|---|
| `release_asked` | The owner wants to give a number back. When they keep it after all, the item closes itself (by `system`) within about an hour | The steps above, from 1. Do not close it before the line is removed: the same wish is not told twice, and the price goes on |
| `request_cancelled` | The customer took a request back after it was approved, so we may have rented a number already. It does not come for requests taken back earlier | Look in Plivo, in the sub-account named in the item, whether a number was rented that no line uses. Give it back, then resolve the item. Nothing rented: resolve it. When the item names no sub-account, the link was undone meanwhile: the platform log says which one it was |
| `removed` | A removed line's number. When it was closed and the number is still rented 3 days after the removal, a second one comes | Give it back |
| `not_found` | Plivo does not show the number | Look in Plivo. **Resolving this item means "I looked in Plivo, this number is not rented any more".** It is the only item whose closing changes something: with the next check the number counts as given back |
| `closing` | The workspace is being deleted. One item for each number, while there is still time to ask the customer | Ask the customer first: a number given back is lost, also when the deletion is cancelled later. Then give it back before the erasure; a line that is still in use needs `pause` and `remove` before that |
| `purged` | The workspace was erased. See below | |

**After an erasure** one `purged` item stays for each number that may still be rented, and one for the linked sub-account. Nobody checks these numbers any more, and Plivo was not asked: look in Plivo yourself. The items hold ids and the last 4 digits only. Every item about these lines that was still open is resolved by the erasure (by `system`), so each number has one open item. Only a `request_cancelled` item stays when its sub-account is not linked any more: nothing else would name it. "Seen before" in a `purged` item names the other places where a check saw the number, newest first: a sub-account whose link was undone or changed, one that was not linked, or our main account. **Look there too, and give a number back in such a place only when you know that nobody else uses it.**

1. Look on the Lines page that no live line uses the number and that no other workspace is linked to the sub-account.
2. Give back every number in the sub-account, also one that was rented but never added here.
3. Delete the trunks in LiveKit, the outbound ones too.
4. Delete the application and the sub-account at Plivo: they hold data of the customer.
5. Resolve the items.

When a deletion is cancelled in time, the lines, the request and the link are as before and calls are answered again at once. A number whose monthly price was already due and unpaid when the deletion was asked for is still unpaid: when its 7 days are over, callers hear the message until it is paid. With the next daily check, open `closing` items say that nothing has to be given back; until then they still ask for it. While a workspace is being deleted, no request becomes approved.

### A number in the wrong place

Item **line_provider_mismatch**: the application is no longer accepted, or Plivo has the number somewhere else than in the linked sub-account. Calls go on. Compare Plivo with the link in the console. The same item for **every** line at once means our own credentials or a changed answer of Plivo, not the lines.

With the reason `busy` it is about calls the AI made: see [Ten times busy](#ten-times-busy).

### The monthly price

See [voice-wallet](voice-wallet.md#the-monthly-price-of-a-number).

### To prove before `VOICE_LINES_ENABLED` goes on

Nothing here has been tried. Do it with a Plivo test account and a line of our own; the real calls have their rows in [voice live line](../testing/voice-live-line.md).

With a Plivo account:

- [ ] The answer for a number names its sub-account in the form we read. With any other form no line can be added.
- [ ] A number of a sub-account is found with our main credentials. If Plivo says "not found" there, every live line gets a mismatch item and every removed one a `not_found` item: stop, and tell a developer.
- [ ] An unknown number is a 404 with a JSON body.
- [ ] An application of a sub-account is found with our main credentials, and its states are spelled as documented.
- [ ] **The call records of a sub-account's number are in our main account's list.** Without them its calls are never confirmed and never charged.
- [ ] A number of a sub-account can be linked to a trunk of our main account.
- [ ] Call transfer (SIP REFER) is allowed on the trunk, for an Indian number to an Indian mobile.

With real calls:

- [ ] The message in three languages, no first word lost, 112 heard digit by digit.
- [ ] The staff phone answers, is busy, does not answer, is switched off. After each failure the caller comes back and hears the message.
- [ ] The staff phone stops ringing at our time limit, and when the caller hangs up.
- [ ] Ending the room after a taken transfer does not cut the call.
- [ ] Which number the staff phone shows.
- [ ] How long a crashed agent stays visible, and whether LiveKit sends a new one.
- [ ] **On the first pilot call: the form of the caller's number** ([how](#to-check-on-the-first-pilot-call)).
- [ ] Key 9 pressed on the caller's phone reaches the voice service.
- [ ] A native speaker has read the Hindi and the Telugu message. **No outside caller before that.**

### Known limits

- **All daily checks start at 00:00 UTC**, one after the other, beside timers and reminders. While Plivo is down each one takes up to half a minute. Fine for a few customers. Before many customers it needs a shared pause after an error, and times spread over the day.
- The item of a removal comes at once, but says where the number is only after a daily check that got an answer. When Plivo cannot be reached, the item stays as it is; the error word is in the console. When staff have closed it, a second one comes 3 days after the removal only if Plivo still shows the number or its answer cannot be read.
- When the app or the voice service is down, the caller hears busy, not the message. The alert for calls we missed fires.

### Our own line

- With `VOICE_LINES_ENABLED` on, `add --label` and every `activate` of a line that was added so ask Plivo again. The number must be in our main account, and the workspace must not be a customer. With the switch off Plivo is not asked, but a customer is still refused.
- A workspace is a customer when it has an open or a connected request for a number, or a linked sub-account. An open request can be taken back and a link undone. **A connected request stays for good**, also when its line is removed.
- So **never try the customer's steps in the workspace that has our real line**: use another workspace for tests. And never put a line of our own into the workspace of a customer.
- A line of our own needs no calling terms, no answer about the field of the business, and pays no monthly price.

## Calling terms, do-not-call list and complaints (ca3-d1)

All of it needs `VOICE_LINES_ENABLED` and `VOICE_AGENT_ENABLED`. With one of them off, the customer's screens do not show it and the routes answer 404. **Nothing calls out yet.** Not checked with a real call.

### The calling terms

The text is `content/legal/calling-terms.md`, shown to everybody at `/calling-terms`. Its first line, `# ...`, is the title. `VOICE_TERMS_VERSION` names its version. Without the text or the version nobody can accept, and no customer's line can be activated.

**To bring the first text or a new one:**

1. Put the text, checked by the owner's advisers, into the file.
2. Choose a new version, for example `2027-01` (1 to 40 letters, digits, dots, `_` or `-`). **Every change of the text needs a new version**, a small one too. Otherwise what was accepted before counts for the new text.
3. Set the same `VOICE_TERMS_VERSION` on Bodhinox-Web and Bodhinox-Worker, and deploy both with the text. The worker reads the text too, because `activate` runs there. The version alone changes nothing.
4. Open `/calling-terms`, then Settings > AI phone calls as an owner: the new version is offered.
5. Tell the owners of the workspaces that have a line. Only an owner can accept, once for each version; the time and the person are stored, and the audit log gets `voice.terms.accepted`.

A new version stops no active line. It counts at the next activation, also after a pause.

### The question about the field of the business

The form for a number asks whether the business is in lending or debt collection, insurance, investment or broking. With "Yes" nothing is sent or saved. With "No" the time of the answer is stored with the request.

A request from before this question has no answer. While it is open, the customer reads that they have to take it back and ask again: do not rent a number for it. When it is connected already, `activate` says `sector_not_answered`:

1. Ask the customer. If the business is in one of these fields, the line does not go live: `remove` it and give the number back.
2. If it is not: `remove` the line, but do not give the number back.
3. The customer asks for a number again and answers the question. Take the new request through the usual steps until it is approved.
4. `add --request <the new request>` with the same number and trunk, then go on from step 2 of [the commands](#the-commands-in-this-order). Resolve the item that the removal opened: the number is in use again.

A connected request cannot be taken back, so there is no shorter way.

### The do-not-call list

Every workspace has its own list, kept by number and not by contact. It is about phone calls only: the opt-out for WhatsApp messages is something else. **A person on the list who phones us is still answered.**

**How a number gets on it:**

| Way | Shown as |
|---|---|
| The caller says clearly that they want no more calls. The agent notices it, and the app also looks for clear sentences in English, Hindi and Telugu | The caller asked for it |
| The caller presses 9, hears a question and presses 9 again within 10 seconds. A 9 counts only without another key 1.5 seconds before and after it | The caller pressed 9 |
| An agent or admin uses **Do not call this number** on the page of the call, or an admin types the number in Settings > AI phone calls | Added by a member |
| A complaint about an unwanted call that is recorded on the page of the call | Added by a member |
| Our staff record a complaint with a number (below) | Added after a complaint |

**The caller hears** that the number is on the list only when the app has confirmed it. Without that answer the caller hears that the wish is noted. A caller with a hidden number, or with one too short for the list, hears that we cannot see the number.

**Taking a number off:** an admin of the workspace, only when the person asked to be called again. A number from a complaint that our staff recorded, or whose contact was erased, can be taken off by our staff only. What stays, and for how long: [data requests](data-requests.md).

**The number of a known contact is the one the contact has now.** The call keeps no number of its own then. So when somebody changes the phone of the contact during the call, or before a member adds the number, the new number goes on the list and not the one that called. The page of the call says so. An admin adds the old number by hand.

**No country is guessed.** A typed number needs `+` or `00` and the country code. A contact that was saved without the country code goes on the list just as it is saved, and then does not match the caller: correct the contact first.

| Refusal | Do |
|---|---|
| `invalid_phone` | Type the whole number with `+` and the country code, for example `+91 98765 43210`. No brackets: a number from abroad with `(0)` or `(020)` is refused |
| `no_number` | The caller's number is hidden or too short, or it was a browser test. There is nothing to put on the list |
| `list_busy` | The same call or number is being written at this moment. Try again |
| `from_complaint` | Only our staff take this number off (below) |
| `not_found` | The call or the entry is gone, or this member may not see the call. Load the page again |
| `terms_changed` (when accepting the terms) | A new version came meanwhile. Load the page, read it, accept it |

A number that is on the list already is not listed twice. When its contact was erased, it counts but is not shown: "The number is on the list" is true, and nothing new appears.

**When a wish was not stored.** Two words in the logs need a person, on the same day:

| Word | Where | Meaning |
|---|---|---|
| `opt_out_lost` (error) | Voice service (LiveKit) | The app did not confirm the wish until the end of the call. The caller heard that it is noted, or that we cannot see the number. It can be on the list all the same, when only the answer was lost |
| `opt_out_no_number` | Web, route `turns` | The contact lost the phone number during the call. **The caller heard that the number is on the list, but there is no entry** |

1. Find the call. For `opt_out_lost`: `call` in the log line is `voice_calls.livekit_call_id`. For `opt_out_no_number`: by the time; the log holds only a hash of the workspace. Use a read-only query and select only the id, the workspace, the time and the line.
2. For `opt_out_no_number` go straight to step 4: the call has no number now, so its page does not mention the list. For `opt_out_lost` ask an admin of that workspace to open `/inbox/calls/ai/<call id>`. **Look first:** when the page says "On the do-not-call list", nothing is missing. When it has neither that nor the button **Do not call this number**, there is no number at the call now: go to step 4.
3. Otherwise the admin uses **Do not call this number** there.
4. When the page cannot help (see step 2), the call is gone or the contact's number was changed: take the caller's number from Plivo's console, by line and time, and tell it to the admin by phone. When the number is hidden there too, there is nothing to add. The admin types it into the list. Never put it in a ticket, a chat or a log.

**During a deployment of the web app** one call can meet both versions: the new one offers the list, the old one refuses the wish with 422. The caller hears that it is noted, and `opt_out_lost` is logged. So deploy when few calls are running, and look for `opt_out_lost` afterwards.

### Complaints

**In the workspace:** an admin with `voice.settings` records a complaint in Settings > AI phone calls or on the page of the call: what it is about and who complained, no words and no number. An unwanted call that is recorded on the page of the call also puts the number on the list. In Settings no number is added. A call whose number is hidden or gone has the button too, but puts no number on the list, and the page says so. A browser test has none. An admin closes it as solved, not about our calls, or not true. A closed complaint cannot be opened again (`complaint_closed`: somebody closed it already). One that we recorded is closed by us only (`complaint_by_staff`).

**For our staff:** Console, Voice health > Complaints. Super admins and support see it, billing does not. It holds the complaints of every workspace, open ones first, the oldest on top. It works also while `VOICE_LINES_ENABLED` is off, because a phone company or an authority can write to us at any time.

| Action | When |
|---|---|
| **Record a complaint** | It reached us. Choose the workspace, what it is about, who complained, and the number if there is one. The number goes on the list of that workspace, and only we can take it off |
| **Close** | It is dealt with: solved, not about our calls, or not true. This is final. We can close the complaints of a workspace too |
| **Take a number off the list** | Only when **the person** has asked for it in writing, and has not asked again since then to be left alone. A request from the workspace is not enough |

- Each needs a reason of 10 to 500 characters, which stays in the audit trail for good. **Write no phone number into it, also not a part of one, and also not another person's.** The app refuses only the number that you typed beside it.
- The page never shows a number, and it has no search for the numbers on a list. Taking a number off does tell our staff whether it was on the list of that workspace, so do it only for the reason above. A removal is written in the audit trail.
- The audit entry of a complaint with a number names the entry on the list (`entry_id`), never the number.

| Refusal | Do |
|---|---|
| `reason_has_number` | The reason holds the number or its last 8 digits, in whatever way they are written. Take them out |
| `invalid_phone` | `+` and the country code first, without brackets, and all digits |
| `reason_required` | 10 to 500 characters |
| `voice_complaint_closed` | Somebody closed it with another result, which stays |
| `unknown_account`, `unknown_voice_complaint` | The workspace was erased meanwhile, or the complaint is not of this workspace. Load the page again |
| `try_again` | Somebody changed the same thing at this moment. Nothing was saved |
| No answer after **Record a complaint** | Look at the list before you try again: sending twice makes two complaints. The two other actions can be repeated safely |

### To check on the first pilot call

Call our own line from an Indian mobile whose number no contact has. Then look with a read-only query at `length(remote_phone)` and `left(remote_phone, 2)` of that row in `voice_calls`: it must be 12 digits that start with 91.

If it is ten digits, Plivo sends the number without the country code, and the list would hold it in that form. Stop, and tell a developer: 91 has to be added for calls on Indian lines only, never by a general rule, because numbers of other countries can have ten digits too. **This must be settled before anything calls out.**

## Calls the AI makes (ca3-c)

**Nobody can be phoned yet.** Four things stop it, each on its own:

- Nothing in the app may create a request to phone somebody, and the database gives no role the right to.
- The rules for whom the AI may phone are not built: their place refuses every call (`rules_missing`), whatever the settings say.
- `VOICE_OUTBOUND_ENABLED` is not set.
- No line has an outbound trunk.

The second half of ca3-d opens it. Until then this part is only for preparing. **Nothing here has been checked with a real call.**

### What the owner sets up before the first call

| # | Who | Step |
|---|---|---|
| 1 | Owner | The line is active, its application is accepted at Plivo, and a super admin has recorded the [filing for calls out](#who-does-what) at the line. Our own line needs both too |
| 2 | Owner | Plivo: an outbound trunk, with a user name and password of its own |
| 3 | Owner | LiveKit, in the project of the voice service: an outbound trunk to that Plivo trunk, with the same user name and password and **only this line's number**. One outbound trunk for each line, and never the trunk for calls in |
| 4 | Operator | On the worker: `npx tsx src/lib/voice/line-cli.ts trunk-out --account <workspace id> --line <line id> --trunk <LiveKit outbound trunk id>` |
| 5 | Owner | On Bodhinox-Worker the four LiveKit settings: `NEXT_PUBLIC_VOICE_LIVEKIT_URL` and `VOICE_LIVEKIT_AGENT_NAME` as on the web, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` as a pair of its own |
| 6 | Owner | Calls have a price and the workspace has money. Without a price nobody is phoned. The limits `VOICE_MAX_LIVE_CALLS` and `VOICE_MAX_LIVE_CALLS_PER_WORKSPACE` are at least 2: one place always stays free for a caller |
| 7 | Owner | One call from the outbound trunk to the owner's own phone with LiveKit's command line tool, without our app: it rings, shows the line's number, and Plivo has its record. Then the same with a phone that is busy, declines, does not answer, is switched off, and has an answering machine |

`trunk-out` switches nothing on, needs no pause and no new outside tests, and calls that come in go on. The same command with another id changes the trunk. It refuses a wrong id (`invalid_trunk`), a trunk that is in use on another line or for calls in (`already_in_use`) and an unknown line (`line_not_found`). It leaves the audit row `voice.line.outbound_trunk_changed`, without the trunk. No command takes the trunk away again: to stop calls out, see below.

### The switches, in this order

Only after the second half of ca3-d is live. Each one after the one before was checked.

1. `VOICE_AGENT_ENABLED`, `VOICE_WALLET_ENABLED` and `VOICE_LINES_ENABLED` are on and proved with calls that come in ([deployment](../deployment/railway.md)).
2. The app is deployed, then the voice service in the version that knows these calls.
3. `VOICE_DIALING_PAUSED=true` on Bodhinox-Worker.
4. `VOICE_OUTBOUND_ENABLED=true` on Bodhinox-Worker.
5. Remove `VOICE_DIALING_PAUSED`. From here the AI phones people. The first request is to a phone of the owner.

### To stop all dialling at once

Set **`VOICE_DIALING_PAUSED=true` on Bodhinox-Worker**. Every value but empty and `false` pauses, a mistyped one too. It counts once the worker has restarted, not in the same second.

- It is asked again right before each dial, so a call that is prepared already is not dialled.
- A phone that rings goes on ringing (45 seconds at most), and a talk goes on to its end.
- **Requests wait and are not deleted.** After the pause the AI phones for them again, except for those whose time is over by then (7 days unless set otherwise). Turning `VOICE_OUTBOUND_ENABLED` off does the same.
- Neither switch decides an unclear dial. The look at Plivo's record and the review list go on.

**One workspace, without a restart:** an admin turns voice off in Settings > AI phone calls. **One line:** `pause`. Both count from the next dial on, and both also stop the agent for calls that come in.

### After a dial

- Busy, not answered or an answering machine: the person is phoned again after 30 minutes, 2 hours and 24 hours. After four dials it ends.
- Somebody answered: the request ends, also when the talk broke off.
- Nobody was dialled, because something is missing (switch, money, trunk, a free place): the request waits and tries again.
- It is not clear whether the phone rang: nobody is phoned again by itself.

The app looks for Plivo's record 3, 10, 30 and 55 minutes after the end of each call. **A record is proof. No record proves nothing:** it never means that the phone did not ring. When Plivo cannot be reached, the next look asks again; only the last one is repeated. A record that shows another number than our line (Plivo changed the carrier) counts at once when it has the same length as the talk our agent had, and otherwise from the look after 30 minutes on.

**Deleting a call that was dialled ends the wish to phone that person**, also when it ended as `busy` or `dial_failed`. Without the call nothing shows any more whether somebody answered. So do not delete such a call while the person is still to be phoned.

### The item "Call made by the AI"

Settings > Needs review, in the workspace, for owners and admins who may use calls and see contacts. It means: the app asked for a call, got no clear answer, and does not know whether the phone rang. It appears **20 minutes after the dial** at the earliest, and only when the call has ended: before that the phone could still ring or talk. When Plivo's record comes meanwhile, the item closes by itself.

1. Open the call from the item. Is there a talk, or an end?
2. Not clear: compare with Plivo's console, by line and time. Our staff do that; the customer cannot.
3. Decide:

| Button | When | Then |
|---|---|---|
| **It went out** | The phone rang, or you are not sure | Nobody is phoned again for this request |
| **Call again** | You are sure that the phone did not ring. No record at Plivo alone is not enough | The AI phones again if every check allows it, the do-not-call list too. Four dials stay the limit |
| **Mark as handled** (the only button) | The person cannot be called again: somebody answered, four dials are over, the request has expired, or the call or the contact is gone | The item closes, nobody is phoned |

**When in doubt, It went out.** "This cannot be decided yet" means: wait some minutes. The audit log gets `needs_review.was_sent` or `needs_review.send_again` with `kind: voice_dial`.

### Ten times busy

Console > Billing reconciliation, item `line_provider_mismatch` with the reason `busy`: the last ten dials of one line all ended as busy. It comes at most once a day for each line, and changes nothing. A refused sign-in of our outbound trunk and a block by the phone company look the same as a person who talks, or who declines the call.

1. Look at these calls in Plivo's console. Plivo has them as busy at the person: nothing is wrong, resolve the item.
2. Plivo does not have them, or refused them: pause the dialling, compare the user name, the password and the number of the outbound trunk at Plivo and LiveKit, and call the owner's phone as in step 7 above. A block: ask Plivo.
3. Resolve the item.

### When a contact is deleted or erased

Its requests go with it, so nobody is phoned for one afterwards. A phone that rings at that moment can go on ringing. For 20 minutes after the last dial to that person:

- **Deleted:** only the number that was dialled waits, also when another contact has it. While an unclear dial to it is open in Needs review, it waits longer: decide the item.
- **Erased** ("Erase all data"): **every new call of the workspace waits**, because nothing shows any more which phone it was. An unclear dial stays in the list without the person and the call, with **Mark as handled** only.

Merging two contacts moves the requests to the one that stays.

**How long requests are kept:** 365 days after their end, then the hourly clean-up deletes them. They hold no words, and a number only while a call runs or is unclear. More: [data requests](data-requests.md).

## What Voice health means

Platform console, Voice health. Ids, codes and counts only.

| Shown | Meaning | Do |
|---|---|---|
| Records complete up to | How far we read Plivo's call records, normally 5 to 7 minutes ago, because a record can appear late. A later call says "cannot check", which is not a suspicion | If it stays old, see the error word below |
| Not confirmed | We have a call that Plivo does not know, or that Plivo says nobody answered, 15 minutes after its end. Possibly invented, or our matching is broken. A call the AI made that failed before anybody answered is not counted: often the phone was never dialled | Repair, below |
| Calls we missed, expected | Plivo has a call we should have a record of. A customer called. On a line that got another trunk: somebody else answered | Look at the web and voice service logs at that time |
| Calls we missed, other | Voice was off, the line was paused, or the caller left at once. Also the unanswered test call of a line that got another trunk | Normally nothing. After a pause or a change of the switch, look at the web and voice service logs for calls from before it (see Pausing) |
| Ambiguous | Two calls fit one record | Compare in Plivo's console |
| Disagrees, duration gap | Plivo and we do not say the same. Our final state is never changed. When Plivo says nobody answered and we have a conversation, the call also stays **not confirmed** | Compare. Often a wrong trunk setting. A conversation on a call nobody answered can be invented: Repair, below |
| Unknown | No word came, and the sweep closed the call. Plivo's record normally settles it later | Many of them: look at the voice service |
| Blocked for leaving India | Plivo code 4590 on a call to one of our lines | Check region pinning; consider LiveKit Scale |

Error words of the records reader:

| Word | Do |
|---|---|
| `sign_in_failed` | The Plivo token is wrong or was rotated. In Plivo keep both tokens active, change `PLIVO_AUTH_TOKEN` in Railway, then remove the old one |
| `too_many` | Plivo's rate limit. It clears by itself |
| `unavailable` | Plivo cannot be reached. The next good run reads the gap, up to 30 days back |
| `bad_reply` | Not one record could be used: Plivo changed the form of its answer. Needs a code change within 30 days; nothing is lost before that. A single odd record on a quiet line looks the same and clears with the next normal call |

If the worker was down for more than 30 days, older calls stay unconfirmed. No tool repairs that, on purpose. Plivo's console keeps 90 days.

## Repair

Use this when calls are not confirmed, and always after a leak of the voice service secret.

1. After a leak, rotate the secret first: [token revocation](token-revocation.md).
2. Check that "Records complete up to" is past the period. Before that, nothing can be said about it.
3. List the calls of the period that are not confirmed. The problem list shows the newest 100 of the last 30 days.
4. Look for each one in Plivo's console, by line and time.
5. Plivo has it: our matching failed. Keep the call and report it to the developers with our call id and Plivo's.
6. Plivo does not have it: the call is false. A person with `voice.settings` deletes it with the delete button on the call's page. Its audio goes with the next hourly clean-up. Nothing is deleted automatically.

## Not verified yet

- How long Plivo needs to write a record, and whether it keeps one for an unanswered call. If it does not, `activate` can never pass its last check, and that check must move to the first real call.
- Whether Plivo can send a status callback for a trunk call at all. The webhook stays off until Plivo says so.
- What the caller hears in step 8, and encrypted transport from Plivo to LiveKit.
