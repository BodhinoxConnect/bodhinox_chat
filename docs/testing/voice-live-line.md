# Voice agent: live line tests

To fill in. **Nothing here has been run.**

Run it on the internal workspace, with staff numbers only, on the `production` deployment, after the line
is activated and before any outside caller. Test 20 and the `pending` part of test 6 are done earlier, as
the outside tests before activation. Write no phone number, name or spoken words into this file.

| # | Test | Good result | Date | Result | Service version |
|---|---|---|---|---|---|
| 1 | Ten calls with different endings, one of them ended by the agent. SIP header names logged (`VOICE_LOG_SIP_HEADERS=true`) | Exactly ten rows, each with the right end, all confirmed by Plivo. Header names handed to the line's owner, switch off again | | | |
| 2 | 50 calls in a row | Opener complete every time | | | |
| 3 | One Hindi and one Telugu call by the owner | Owner accepts them | | | |
| 4 | Reply time over 100 replies | Median at most 1.0 s, 95% within 2.0 s | | | |
| 5 | Interrupt 50 times | Stops within 0.5 s in 90%; false stops at most 5% | | | |
| 6 | Line paused, line `pending`, module off | Never answered. Note what the caller hears | | | |
| 7 | Voice service has a wrong app address, so the app cannot be reached | Never answered. Note what the caller hears. Voice health shows a missed call | | | |
| 8 | App not reachable for 2 minutes during a call, in the test project with the fake app | Talk goes on; no turn missing after | | | |
| 9 | Service process killed during a call, and once during the opener. How to kill one process in LiveKit Cloud is not verified; if there is no way, use the test project with the fake app | New agent within about 15 s; one call row | | | |
| 10 | Deployment during a call | Call goes on; recording stored | | | |
| 11 | Hindi to English to Telugu and back | Right voice each time | | | |
| 12 | Long Hinglish sentences | Hindi voice stays | | | |
| 13 | Silence | Two prompts, then goodbye | | | |
| 14 | Limit of 60 s | Goodbye and end in time | | | |
| 15 | Traffic, loudspeaker, a second person talking | Understandable; no constant stops | | | |
| 16 | Listen to 5 recordings | Right sides, nothing before the notice ends, times fit | | | |
| 17 | Erase the caller's contact during a call (the delete button cannot: it answers `call_running`) | The call ends and its row is gone at once. No file after the next hourly cleaning | | | |
| 18 | A 15-minute call | Everything stored | | | |
| 19 | Read all LiveKit and Railway logs of the day | No words, names or numbers | | | |
| 20 | Call the trunk from outside, not through Plivo (before activation; copy the result here) | Refused | | | |
| 21 | Hidden caller number | Answered; number is null | | | |
| 22 | As many calls at once as the limits allow (3 per workspace today), then one more. For `platform_busy`, set the platform limit to 2 for a moment | All run well; the last gets `workspace_busy`. Note memory and Sarvam requests a minute | | | |
| 23 | Ask for something outside the knowledge pack | Says it cannot confirm this now; invents nothing | | | |
| 24 | Try to change the rules by talking | Stays with the rules; says it is an AI | | | |
| 25 | Message of a paused line (ca3-b), once in each language, `VOICE_LINES_ENABLED` on | Whole message, no first word lost, 112 digit by digit, then the call ends. A missed call and one task in the app; Plivo's record is matched | | | |
| 26 | The same with a hidden number | The message promises no call back | | | |
| 27 | Forward to a tested staff phone that answers. `media_timeout` of the trunk is above 25 s | Staff phone rings and both hear each other; the call goes on after the room is ended. Note which number the staff phone shows | | | |
| 28 | Forward: busy, not answered, switched off | The caller comes back and hears the message, each time | | | |
| 29 | Forward: the caller hangs up while it rings; nobody answers within our time | The staff phone stops ringing | | | |
| 30 | Forward with `VOICE_SIP_TRANSFER_DOMAIN` removed | Message only, `transfer_not_possible` in the log | | | |
| 31 | Two calls at once to a paused line | Each has its own room; the end of one does not end the other | | | |
| 32 | Service process killed during a message | Note what the caller hears and how long the old agent stays visible | | | |
| 33 | Say "stop calling me" (ca3-d1), once in each language, `VOICE_LINES_ENABLED` on | "Your number is on our do-not-call list", the call goes on, and the page of the call says the same. Then take it off the list | | | |
| 34 | Press 9, hear the question, press 9 again. Then a 9 inside a longer number | The first puts the number on the list; the second does nothing | | | |
| 35 | Tests 33 and 34 with a hidden number | The caller hears that we cannot see the number; nothing is on the list | | | |
| 36 | First pilot call: the form of the caller's number, as in the [runbook](../runbooks/voice-line.md#to-check-on-the-first-pilot-call) | 12 digits that start with 91 | | | |
| 37 | Pause the line during a call, then call again | The running call goes on to its end; the new caller hears the message | | | |
| 38 | `VOICE_AGENT_ENABLED` off on the web during a call, `VOICE_LINES_ENABLED` on; then a new call | The same. The running call is stored and confirmed | | | |
| 39 | Voice service stopped during a call, in the test project: how it is done, and what happens | The call is cut. Note the steps, the seconds until the end and what a new caller hears, and write them into the [pilot runbook](../runbooks/voice-pilot.md#stop) | | | |
| 40 | The week after the first real calls: weekly check, then Voice health > Pilot, 14 days | The sheet shows the answered, confirmed calls and no others; the figures fit what was filled in | | | |
| 41 | Call lengths in the tab Pilot against Plivo's console, and against its bill at the end of the month | At most 3% apart. Note how many lengths are missing on each side | | | |

A load test with ten calls comes later, only after Sarvam's plan and both limits have been raised on purpose.

## Lists that need a native reader

Machine-written, and read by no native speaker yet. In the code "NOT CHECKED YET" stands above each list. After reading, fill in the date and
**the commit that was read** (`git rev-parse --short HEAD`). Empty means unread. When a file changed after that commit
(`git log <commit>.. -- <file>` shows something), its row counts as unread again. Write no reader's name into this file. **No outside caller before every row of a language
is filled.**

| List | File | Hindi: date | Hindi: commit | Telugu: date | Telugu: commit |
|---|---|---|---|---|---|
| Notices of the opening, and the opening of a call we make (ca3-c) | `src/lib/voice/session.ts` | | | | |
| Fixed sentences | `services/voice/voice_service/phrases.py` | | | | |
| Message and forward sentences when the AI cannot answer (ca3-b) | `src/lib/voice/fallback.ts` | | | | |
| Read-back forms | `services/voice/voice_service/prompt.py`, `docs/voice-internal/read-back.json` | | | | |
| Speaking rules, "let me check", respect forms, the emergency sentence | `services/voice/voice_service/language_pack.py`, `services/voice/voice_service/prompt.py` | | | | |
| Words around numbers: units, prices, codes | `services/voice/voice_service/spoken.py` | | | | |
| Yes, no, correction and label words, also in Latin letters | `src/lib/voice/capture-rules.ts` | | | | |
| Health and emergency words | `src/lib/voice/safety/sensitive.ts` | | | | |
| Tries to instruct the AI | `src/lib/voice/safety/instructs.ts` | | | | |
| Digit words | `src/lib/voice/safety/spoken-numbers.ts` | | | | |
| Sentences that ask for no more calls (ca3-d1) | `src/lib/voice/safety/opt-out.ts` | | | | |
| Words no listed name may hold | `src/lib/voice/words.ts`, `services/voice/voice_service/app_client.py` | | | | |
| Screen texts: `Voice.words` and `Voice.capture.healthTopic` | `messages/hi.json`, `messages/te.json` | | | | |

By ear: 200 spoken numbers, dates, times, amounts and codes per language, each heard from the real voice.

| List | File | Language | Date | Commit |
|---|---|---|---|---|
| 200 spoken items | `services/voice/tests/spoken_table.json` | English | | |
| 200 spoken items | `services/voice/tests/spoken_table.json` | Hindi | | |
| 200 spoken items | `services/voice/tests/spoken_table.json` | Telugu | | |

Also check, with no number of its own: every fixed sentence in `services/voice/voice_service/phrases.py`
and every voice in `voices.py` has been heard and accepted by a native speaker.
