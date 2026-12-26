# Runbook: AI calling lines

For Bodhinox's own line (ca1-d) and for the lines of customers (ca3-b). It covers connecting, activating, pausing and removing a line, giving a number back, what Voice health tells you, and what to do when a call is not confirmed.

**A customer's line:** go to [A line for a customer](#a-line-for-a-customer-ca3-b). The parts before it are about our own line; steps 7 and 8 and the refusals of `activate` are the same for both.

Rules:

- The owner types every password into Plivo and LiveKit. The app, the voice service and Claude never see them.
- **No line goes live before both outside tests (steps 7 and 8) have passed.** The `activate` command asks for their times and refuses times older than 24 hours.
- After any change to a trunk, do steps 7 and 8 again.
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

`add` refuses a trunk id that is not `ST_` followed by letters or digits (`invalid_trunk`) and stores nothing. Copy the id from LiveKit. While `VOICE_LINES_ENABLED` is on, `add --label` also asks Plivo and takes only a number of our main account.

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

Every step leaves an audit row without the number: `voice.line.created`, `voice.line.activated` (with the two test times), `voice.line.paused` and `voice.line.removed`. `via: operator_command` in it shows that this command made it.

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

**Every working day:** look at Voice health > Lines for new requests (nothing else tells us of them), and at Billing reconciliation for new items about numbers.

### Who does what

| # | Who | Step |
|---|---|---|
| 1 | Customer | Settings > AI phone calls: asks for a number. Needs the plan feature `voice_agent` and room under `voice_lines` |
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
| 5 | `activate --account <id> --line <line id> --agent <agent id> --direct-sip-refused-at <time> --call-rang-at <time> --fallback-heard-at <time>` | At most 24 hours after the tests, and about 10 minutes after the **last** test call, one of step 4 too: Plivo's record of it must have been read (until then `answered_elsewhere` or `no_unanswered_record`). **The calling balance must cover the first month.** It takes the month and says so. When it says that the owner has asked to give the number back, ask them first |

- To stop: `pause`. To start again: step 3 and `activate`. On a paused line the test call is answered with the message, so `--call-rang-at` and `--fallback-heard-at` may be the same call.
- **Another trunk:** `pause`, then `trunk --account <id> --line <line id> --trunk <LiveKit trunk id>`, then from step 2. The number, the calls and the paid month stay. As proof, only tests, Plivo's record of the unanswered call and message calls that **began after** the change count. But a call that was answered elsewhere, also one on the old trunk, blocks `connect` and `activate` (`answered_elsewhere`) until it is 24 hours old: waiting 15 minutes is not enough. A new password on the same trunk needs no command, but both outside tests again.
- `add` can be run again with the same request, number and trunk: it finds the line it made before and says what that line does now.
- The label form of `add` is for our own line only. It is refused (`request_needed`) for a workspace that asked for a number or is linked at Plivo, so leave no request open in our own workspace. Only with `VOICE_LINES_ENABLED` on does it ask Plivo whose number it is: always run it where the switch is on. With the switch on and no Plivo variables (as on staging), no line can be added at all, not even our own (`provider_not_checked`).
- While a workspace is being deleted, `add`, `connect` and `activate` are refused. `pause`, `stop-forward`, `remove`, `trunk` and `allow-forward` work.

| Refusal | Do |
|---|---|
| `kyc_not_accepted`, `link_changed` | Look at the application and the link in the console, then run the command again |
| `number_not_in_subaccount` | Plivo does not have this number in the sub-account of this workspace. Check number, sub-account and link. Never go on |
| `number_not_in_main_account` | `add --label` was used for a number that is not in our main account. A customer's number is added with `--request` |
| `workspace_closing` | The workspace is being deleted. Do not go on; see [Giving a number back](#giving-a-number-back) |
| `provider_not_checked` | Plivo gave no clear answer, or its variables are missing where the command runs. Nothing was changed. Try again later |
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
4. LiveKit: delete the trunk.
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
3. Delete the trunks in LiveKit.
4. Delete the application and the sub-account at Plivo: they hold data of the customer.
5. Resolve the items.

When a deletion is cancelled in time, the lines, the request and the link are as before and calls are answered again at once. A number whose monthly price was already due and unpaid when the deletion was asked for is still unpaid: when its 7 days are over, callers hear the message until it is paid. With the next daily check, open `closing` items say that nothing has to be given back; until then they still ask for it. While a workspace is being deleted, no request becomes approved.

### A number in the wrong place

Item **line_provider_mismatch**: the application is no longer accepted, or Plivo has the number somewhere else than in the linked sub-account. Calls go on. Compare Plivo with the link in the console. The same item for **every** line at once means our own credentials or a changed answer of Plivo, not the lines.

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
- [ ] A native speaker has read the Hindi and the Telugu message. **No outside caller before that.**

### Known limits

- **All daily checks start at 00:00 UTC**, one after the other, beside timers and reminders. While Plivo is down each one takes up to half a minute. Fine for a few customers. Before many customers it needs a shared pause after an error, and times spread over the day.
- The item of a removal comes at once, but says where the number is only after a daily check that got an answer. When Plivo cannot be reached, the item stays as it is; the error word is in the console. When staff have closed it, a second one comes 3 days after the removal only if Plivo still shows the number or its answer cannot be read.
- When the app or the voice service is down, the caller hears busy, not the message. The alert for calls we missed fires.

## What Voice health means

Platform console, Voice health. Ids, codes and counts only.

| Shown | Meaning | Do |
|---|---|---|
| Records complete up to | How far we read Plivo's call records, normally 5 to 7 minutes ago, because a record can appear late. A later call says "cannot check", which is not a suspicion | If it stays old, see the error word below |
| Not confirmed | We have a call that Plivo does not know, or that Plivo says nobody answered, 15 minutes after its end. Possibly invented, or our matching is broken | Repair, below |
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
