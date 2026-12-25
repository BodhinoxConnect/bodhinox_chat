# Runbook: our own AI calling line

For Bodhinox's own line only (ca1-d). Customers cannot connect a line yet. It covers connecting, activating, pausing and removing the line, what Voice health tells you, and what to do when a call is not confirmed.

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

Times need a zone, for example `2027-03-20T15:04+05:30`. The command prints line ids and the last four digits, never the whole number. Exit code 0 is done, 1 refused or failed, 2 wrong use.

`add` refuses a trunk id that is not `ST_` followed by letters or digits (`invalid_trunk`) and stores nothing. Copy the id from LiveKit.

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
| `answered_elsewhere` | No record of the last 24 hours shows a call on this line that was answered, but not by our agent, and none is still being checked (up to 15 minutes after the call). If one was answered elsewhere, check in Plivo what the number is connected to, correct it, and activate when that call is more than 24 hours old, with new outside tests. `remove` and `add` of the same number skip this wait, but the new line still needs both outside tests |

Every step leaves an audit row without the number: `voice.line.created`, `voice.line.activated` (with the two test times), `voice.line.paused` and `voice.line.removed`. `via: operator_command` in it shows that this command made it.

## Connecting the line

The deploy order around these steps is in `docs/deployment/railway.md`, "Line and call status (ca1-d)".

| # | Who | Step |
|---|---|---|
| 1 | Owner | Plivo: number rented, KYC done, balance above the alert level |
| 2 | Owner | LiveKit: one inbound trunk whose `numbers` holds **only this number**, with `auth_username` and `auth_password`, `ringing_timeout` 20 s and `max_call_duration` 960 s. A callee dispatch rule with `randomize: true` and the agent's name |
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

`pause` refuses new calls with `line_paused`; running calls go on. It works whatever the plan or the settings say. To start again, repeat steps 7 and 8 and use `activate`.

Voice health decides whether a missed call was expected from the line's status and the `VOICE_AGENT_ENABLED` switch **at the moment the record is processed**, some minutes after the call. So after pausing a line or changing the switch, look at "Calls we missed, other" too.

To stop all AI calls, turn `VOICE_AGENT_ENABLED` off. Running calls still end and settle.

## Removing

Use this for a line that was added with a wrong number or trunk, or that is no longer used.

1. An active line first: `pause`, and wait until its running calls have ended.
2. `remove`. It takes only a `pending` or `paused` line (`wrong_status` otherwise) without a running call (`calls_running`), whatever the plan or the settings say.
3. The number, the trunk and the line's place in the plan are free at once: `add` can use them again. The new line starts as `pending` and needs both outside tests.

The calls of a removed line stay. There is no undo: add the line again. Removing changes nothing at Plivo or LiveKit; when the number is no longer used, the owner also removes it from the trunk there.

## What Voice health means

Platform console, Voice health. Ids, codes and counts only.

| Shown | Meaning | Do |
|---|---|---|
| Records complete up to | How far we read Plivo's call records, normally 5 to 7 minutes ago, because a record can appear late. A later call says "cannot check", which is not a suspicion | If it stays old, see the error word below |
| Not confirmed | We have a call that Plivo does not know, or that Plivo says nobody answered, 15 minutes after its end. Possibly invented, or our matching is broken | Repair, below |
| Calls we missed, expected | Plivo has a call we should have a record of. A customer called | Look at the web and voice service logs at that time |
| Calls we missed, other | Voice was off, the line was paused, or the caller left at once | Normally nothing. After a pause or a change of the switch, look at the web and voice service logs for calls from before it (see Pausing) |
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
