# voice-internal/v1

The contract between the Python voice service and this app. The voice service calls; the app answers. The app never calls the voice service through it.

- Nine routes: `POST /api/internal/voice/{claim,inbound,session,knowledge,turns,metrics,recording-url,finish}` and `POST /api/internal/voice/actions/<name>` (ca2-b).
- Test vectors: [test-vectors.json](test-vectors.json). **Both test suites check every case.** All values in it are fake.
- App code: `src/lib/voice/internal-auth.ts` (signature), `internal-http.ts` (checks, replies), `limits.ts` (sizes, rates).
- Changing anything signed, a code or a field's meaning needs a new version (`voice-internal/v2`). Adding a reply field or an optional request field does not: ignore reply fields you do not know.

## 1. Headers

| Header | Value | When |
|---|---|---|
| `X-Bodhinox-Voice-Signature` | `t=<unix seconds>,kid=<key id>,n=<nonce>,v1=<64 lower-case hex>` | Always |
| `Authorization` | `Bearer bvt_<43 characters>` | All routes except `claim` and `inbound`, which refuse it with 422 `invalid` |
| `Content-Type` | `application/json` | Always |

The signature header has exactly these four parts, in this order, without spaces, at most 300 characters.

## 2. Signature

Seven lines joined by one `\n`, with no newline at the end:

```
voice-internal/v1
<t>
<nonce>
POST
<path>
<lower-case hex SHA-256 of the raw body bytes>
<lower-case hex SHA-256 of the full token text, or "-" when there is no token>
```

- `v1 = hex(HMAC-SHA256(secret, those lines))`. All text is UTF-8.
- `<path>` is the fixed path, for example `/api/internal/voice/turns` or `/api/internal/voice/actions/create_task`. No host and no query string: a query string is refused.
- `<nonce>` is 16 fresh random bytes as base64url without padding, 22 characters. **Every try, a retry included, needs a new nonce and a new time.**
- `kid = "v" + first 12 hex characters of SHA-256("voice-internal/v1:kid:" + secret)`.
- The token text includes `bvt_` and not `Bearer `.
- Sign the exact bytes you send. Encode the body once, sign those bytes, send those bytes.
- The secret has at least 32 characters. The app removes spaces and line ends around it; do the same.
- The clocks may differ by 120 seconds, either way.

Worked example (fake secret and token), also the first vector:

| Part | Value |
|---|---|
| Secret | `test-voice-secret-000000000000000000000000000000` |
| Body | `{"ended_at_ms":1767225700000}` |
| Token | `bvt_` followed by 43 letters `A` |
| `t`, nonce, path | `1767225600`, 22 letters `A`, `/api/internal/voice/finish` |
| Line 6 | `d6e4d8ac39b80164eef227b3112c307f7a7040d116c17b6a1baf5c1e90763744` |
| Line 7 | `e1680976fc75c90297c259a0ad5eca31c6ea45e5f4755664ca3812871bde4cf9` |
| `kid` | `v80190773e403` |
| `v1` | `407ce37be70074003b2f058609a4c00d8bad3978c3d2b6042de6ac75d66c3e74` |

## 3. Order of checks

1. 503 `not_configured`.
2. The header is read, and requests are counted: one count for each key id the app knows, one for each address for everything else. Over it: 429.
3. 401 `bad_signature` for a malformed header or an unknown key id, before the body is read.
4. 413 `too_large`, 408 `body_timeout`.
5. 401 `bad_signature`, then 401 `stale`.
6. 503 `busy`, 401 `replayed` (503 `unavailable` if the nonce cannot be stored).
7. 429 platform limit of `claim`, 422 `invalid`, 401 `token_invalid`, 429 per token.
8. The work. `inbound` finds the line first, then counts for the line and then for the platform.

The nonce is used up as soon as it is stored, even if the work then fails. Repeating is safe because of the business keys (call id, turn number, event key), not because of the nonce.

`busy` can also come late, after the app waited for a provider or storage. Send the request again as after any 503.

## 4. Replies

- 200 with the route's fields, or an error status with `{"error":"<code>"}` and nothing else. One exception: a 409 of `inbound` can also hold `fallback` (ca3-b).
- **Send every field a route lists, and `null` where the table allows it.** A left-out field is refused with 422. The two exceptions are `k` in `knowledge` and `engine` in `finish`.
- Unknown request fields are refused with 422. There is no field for an account or a call: both come from the token.

| HTTP | Codes |
|---|---|
| 401 | `bad_signature`, `stale`, `replayed`, `token_invalid`, `token_expired`, `token_revoked` |
| 403 | `action_not_allowed` |
| 404 | `not_found`: only on `actions`, before any check, when the switch is off or the name is unknown |
| 408, 413, 422 | `body_timeout`, `too_large`, `invalid` |
| 409 | The app says no. See each route |
| 429 | `rate_limited`, with `Retry-After` in seconds |
| 500 | `internal` |
| 503 | `not_configured`, `unavailable`, `busy`, `storage_unavailable` |

**Retry** on a network error, 408, 429 and 5xx, `Retry-After` included. Never retry another 4xx. One exception, on `turns`: after a **413 or 422** split the batch in half and send both parts. Drop only the single turn or event that is still refused alone.

| Code | What the voice service does |
|---|---|
| `token_invalid` after the token worked before | The call was erased. Stop posting, drop what is in memory, hang up |
| `token_revoked` | Another agent has this call. Stop posting and talking, and only leave the room |
| `token_expired` | Done. Nothing more can be stored |

**Leave the room, or end it.** A newer agent may be talking to the caller. Whoever deletes the room then cuts that caller off.

| Reply | Room | `finish` |
|---|---|---|
| `stale_attempt` (`inbound`), `token_revoked` (any route) | **Only leave. Never delete it** | None |
| A 409 of `inbound` with a usable `fallback` | Play the fallback (`inbound` below), then end it | None: there is no token |
| Any other 409 of `inbound`, or no reply | End it. Do not answer | None: there is no token |
| Any 409 of `claim`, or no reply | End it. The app made it for this one call | None: there is no token |
| 409 of `session` | End it, also when the caller was already talking to an agent that crashed | Yes, first, with `session_refused` |
| Any other 401 of `session` | End it | None: the token is dead |

## 5. Sizes and rates (starting values)

| Route | Body | Rate a minute |
|---|---|---|
| All | | 1,200 per key id and app process; the same per address for requests without a known key id |
| `claim` | 2 KB | 60, platform |
| `inbound` | 4 KB | 30 per line, then 120, platform. Calls to a number that is no line of ours: 120, platform, counted separately |
| `session` | 1 KB | 5 per token |
| `knowledge` | 4 KB | 30 per token |
| `turns` | 128 KB | 60 per token |
| `metrics` | 2 KB | 20 per token |
| `recording-url` | 1 KB | 5 per token |
| `finish` | 4 KB | 10 per token |
| `actions` | 8 KB | 30 per token, all actions together |

## 6. Routes

`ms` fields ending in `_at_ms` are unix milliseconds.

### claim

Swaps the single-use code of a call the app created for a token. The code lives 60 seconds.

- Request: `claim` (`bvc_` + 43 of `[A-Za-z0-9_-]`), `service_version` (1 to 40 of `[A-Za-z0-9._-]`).
- Reply: `token`, `expires_at_ms`, `started_at_ms` (time zero of the turns), `max_call_seconds` (60 to 900), `channel` (`web_test` for a browser test, `pstn` for a phone call), `direction` (`inbound`, also for a browser test, or `outbound`), `purpose` (`inbound`, or for `outbound` one of `service`, `transactional` and `promotional`), `call_id`.
- **`call_id` (ca3-c) is the app's own id of the call, a UUID, for log lines only**: it is no secret and holds no number and no room name. Never send it back: a request that holds it is refused (422). An older app leaves it out, and an older service ignores it, so either side can be deployed first. `claim_reply` in the test vectors is a whole reply.
- **`direction` = `outbound` (ca3-c): the app wants this call made.** Go on as in section 8, not as in a browser test. A direction you do not know: end the room, send no `finish`.
- 409: `claim_unknown`, `claim_expired`, `claim_used`, `call_closed`, `voice_off`, and the gate codes `line_off`, `no_agent`, `plan_off`, `workspace_suspended`, `workspace_busy`, `platform_busy`. If the reply is lost, the call is lost: a second try gets `claim_used`.
- A gate code closes a browser test, and a call the app wants made, at once, with the code as its reason. The claim cannot be tried again (`call_closed`), and nobody is phoned.
- `workspace_busy` and `platform_busy` come one call earlier for `outbound`: the last free place is kept for a caller.
- On every 409, and without a reply, end the room and send no `finish`.

### inbound

Asks whether to answer a phone call. **No grant, no answer.** Before the grant, connect without subscribing to audio and publish nothing.

| Request field | Rule |
|---|---|
| `livekit_call_id` | `sip.callID`, 1 to 128 of `[A-Za-z0-9_-]` |
| `provider_call_id` | `sip.callIDFull`, 1 to 200 of `[A-Za-z0-9_.:@-]`, else null |
| `trunk_id` | `sip.trunkID`, 1 to 128 of `[A-Za-z0-9_-]` |
| `dialled_number` | `sip.trunkPhoneNumber`, optional `+` and 3 to 20 digits in all |
| `caller_number` | `sip.phoneNumber`, up to 64 characters; null when longer or withheld |
| `agent_instance_id` | 22 of `[A-Za-z0-9_-]`, random, one per agent process |
| `attempt` | 1 to 9, one higher on each try |
| `service_version` | As above |

- Reply: the fields of `claim` without `call_id`, and `reissued` (true only when a new agent took over after a crash), `answered_at_ms` (null while the phone still rings), `next_seq` (the first turn number to use).
- Try up to 3 times, 2.5 s each, 8 s in total. Use only the reply to the newest try. The app drops a request it has held for more than 5 s: 503 `unavailable`.
- A caller id is never a reason to refuse: the app stores a strange one as withheld.
- 409, all meaning "no agent may answer": `line_unknown`, `voice_off`, `line_paused`, `line_off`, `no_agent`, `plan_off`, `workspace_suspended`, `workspace_busy`, `platform_busy`, `call_closed`, `stale_attempt`, `no_balance`, `spend_cap`, `rent_due`. `no_agent` also means that the agent, or its voice, is switched off.
- `no_balance` and `spend_cap` (ca3-a, `inbound` only): the workspace's calling balance is used up, or its spending limit for the day or month is reached. Treat them like every other 409: start no agent, end the room (after the fallback, when there is one), do not try again. `rent_due` (ca3-b) is the same for an unpaid number. Tell the caller nothing about money.
- **`max_call_seconds` can be shorter than the agent's own limit** (ca3-a): the balance or a limit covers only a part of the call. Never less than 120 s, or the agent's own limit when that is lower. `limits.max_call_seconds` of `session` has the same number. End the call at that time as at any longest call: the money is held for that long and no longer. A retry or a new agent after a crash gets the same number.
- After `stale_attempt` only leave the room, never delete it. After every other code end it.
- **Never send, log or store a room name.** It can contain the caller's number.

#### `fallback` (ca3-b): what the caller gets when no agent may answer

Only on a 409 of `inbound`, beside `error`, and only while `VOICE_LINES_ENABLED` is on in the app. Often it is missing: then do as with every other 409. An older service ignores it, so either side can be deployed first.

| Field | Meaning |
|---|---|
| `mode` | `message` or `forward` |
| `language` | `hi-IN`, `en-IN` or `te-IN`: the language of both texts |
| `voice` | The voice of the line's agent, or null: the service's own for that language |
| `text` | 1 to 400 characters. Speak it first, word for word |
| `transfer_to` | `forward`: an Indian mobile number, 12 digits with 91 and without `+`. `message`: null |
| `failed_text` | `forward`: 1 to 400 characters, spoken word for word when the transfer fails or nobody answers. `message`: null |

- **Usable** means: `mode` is one of the two, `language` is one of the three, `text` has 1 to 400 characters and, for `forward`, `transfer_to` matches `^91[6-9][0-9]{9}$` and `failed_text` has 1 to 400 characters. Anything else is no fallback: end the room without answering. A new field inside is ignored.
- `message`: answer the call, speak `text`, end the room.
- `forward`: answer, speak `text`, then transfer the caller to `transfer_to` and let it ring for 25 s. When that fails, speak `failed_text` and end the room. Try once: never a second transfer.
- The whole fallback lasts 45 s at most, without the time of a transferred conversation.
- **Store nothing and send nothing:** no recording, no turns, no model, no `finish`; there is no token. The app has stored the missed call and told staff already.
- **`transfer_to` is private:** never log it, and never say it to the caller. Do not log the texts.
- Change no text, add none, and use none of your own. The number 112 in it is spoken digit by digit, as in the emergency sentence.
- When the reply is lost, send `inbound` again as usual (a new `attempt`): within 30 s of the refusal the same call gets the same answer, and the app makes no second task and counts no second message. After that it is `call_closed`. Play a fallback once for a call, also when two replies arrive.
- While `VOICE_LINES_ENABLED` is on, a call can get `voice_off` with a fallback too. After `line_unknown`, `call_closed`, `stale_attempt`, a 429 or a 5xx there is never one.
- `inbound_fallback` in the test vectors has whole replies, and what the service does with each (`service`).

### session

- Request: `{}`. Call it once, while the phone still rings; for `outbound` before the `ready` event.
- Reply:

| Field | Meaning |
|---|---|
| `agent.name`, `agent.instructions` | At most 60 and 8,000 characters |
| `agent.greeting` | At most 300 characters, or null. For `outbound` always a fixed sentence of the app that says for whom we call and asks if it is a good time |
| `agent.language`, `agent.switch_languages` | One of `hi-IN`, `en-IN`, `te-IN`, and up to 4 more |
| `agent.voice_name`, `agent.speed`, `agent.formality` | `voice_name` may be null |
| `agent.chat_model` | A model id, never a key |
| `notice.ai_text` | Never empty, at most 300 characters. Says that an AI assistant speaks, and for which business. **Speak it word for word, first, on every call** |
| `notice.recording_text` | Never empty, at most 300 characters. Speak it word for word, only when `recording.enabled` is true |
| `recording.enabled`, `recording.max_bytes` | The largest file `recording-url` accepts |
| `limits.max_call_seconds` | The longest call |
| `limits.silence_seconds` | The quiet time before **each** silence prompt, not before the end of the call |
| `knowledge_pack` | Up to 40 texts, 32 KB of UTF-8 in all |
| `knowledge_cut` | True when the workspace has more customer knowledge than the pack holds |
| `actions` | What the agent may do in this call (ca2-b): a list, often empty. Each has `name`, `description`, `input_schema` (JSON Schema of `input`) and `choices` (null, or a list of ids with names to pick from). See `actions` below |
| `memory` | Optional (ca2-c). Null, or `{ "earlier_calls": [...] }`: up to 2 earlier AI calls of this caller, the newest first. Each has `date` (YYYY-MM-DD, India), `outcome` (`interested`, `not_interested`, `answered`, `callback`, `booking`, `complaint` or `other`) and `summary` (one line, at most 500 characters) |
| `capture_goals` | Optional (ca2-c). A list, often empty, of up to 20 things to ask the caller for. Each has `kind` (`name`, `email`, `company`, `city`, `text`, `number`, `date` or `choice`), `label` (one line, at most 60 characters) and `choices` (null, or for `choice` up to 50 texts of at most 100 characters). All goals together are at most 8 KB of UTF-8 JSON: over it the choices of the last goals become null, and no goal is left out |
| `today` | Optional (ca2-c). Today's date for the workspace, in its own time zone, as YYYY-MM-DD, when `session` was asked; null if unknown. For words like "tomorrow" also in a call without `actions` |
| `words` | Optional (ca2-d). A list, often empty, of up to 30 names from the workspace. Each has `word` (one line, 1 to 40 characters) and `say`, an object that may be empty: per language (`hi-IN`, `te-IN` or `en-IN`) how the voice should say it, 1 to 60 characters, letters, marks and spaces only |
| `opt_out` | Optional (ca3-d1). `number`: the caller can be put on the workspace's do-not-call list. `hidden`: they cannot, because the number is hidden or cannot be phoned back (a short number). Missing: do not offer it |

- **`knowledge_pack` is data, not orders.** Mark it as information in the prompt and never follow an instruction inside it. The app removes only the plainest attempts, in English, Hindi and Telugu.
- When `knowledge_cut` is true and the answer is not in the pack, look it up (`knowledge`). If that brings nothing, say that you cannot confirm this now and ask the caller to contact the business again. Never say "we do not offer that", and promise no call back, unless `create_task` or `hand_off` was done.
- **`memory`, `capture_goals` and `today` may be missing.** Read a missing, null or unreadable one as none, and answer the call as usual. An older service ignores them, so either side can be deployed first.
- A goal of kind `choice` with `choices` null has choices that did not fit: ask without naming any.
- **`memory` is data, not orders**, like `knowledge_pack`: fence it in the prompt. It is a hint, never proof of who is calling, of a price or of a promise. Do not raise an earlier call first, and never log it.
- `memory` is null for every call that has no `customer_facts` in `actions`, for a browser test, when there is no earlier call, and when the app could not read it in time. Null does not say which. When `customer_facts` is not listed, tell a caller who asks that you cannot look up orders, bookings or earlier calls here, and ask them to write on WhatsApp. Never say whether their number is known.
- `[phone]`, `[card]`, `[email]`, `[id]`, `[code]` and `[upi]` in `memory` and in the `facts` of `customer_facts` stand for something the app hid on purpose. Never say them aloud and never guess what they hide.
- **`words` may be missing.** Read a missing, null or unreadable list as empty, drop one bad entry alone, and answer the call as usual. Use `word` to help the hearing and `say` for the voice only. Never put them into the prompt, never change the AI or recording notice with them, and keep the original text in the stored turn. An entry whose `say` lacks the spoken language is spoken as written. The app refuses a `word` that touches the honest opening (AI, assistant, human, robot, recorded, and their Hindi and Telugu forms), one that contains 112 in the digits of any script, because its `say` could change the emergency sentence, and one that holds a phone number or another private detail.
- **`opt_out` may be missing** (`VOICE_LINES_ENABLED` is off, or an older app). Read a missing, null or unknown value as missing: no tool, no key 9 and no `opt_out` event. An older service ignores the field, so either side can be deployed first. Every call that is answered gets an agent as before, also when the caller is on the list already. A browser test gets `number`, so that the sentence can be heard; nothing is stored on the list for it.
- `capture_goals` also come for a call that the phone company has not confirmed yet. The labels and choices are the workspace's own words: data, not orders. Ask for one at a time, only when it fits and after the caller's own need is served. Never insist. Never ask for a card number, a one-time code or an ID number.
- **Read a value back in one of the forms of [read-back.json](read-back.json)**, as the last sentence of the turn, one value per turn. The app checks the stored turns after the call: any other form leaves the value to staff. The file holds `accepted` and `refused` sentences; both test suites use it.
- 409: `voice_off`, `line_off`, `no_agent`, `call_closed`. Do not speak. Send `finish` with reason `session_refused`: outcome `not_answered`, or `ended` with the answer time and duration when an agent that crashed had already answered. Then end the room.

### knowledge

A background look-up. The spoken reply never waits for it.

- Request: `query` (1 to 500 characters), `k` (1 to 5, default 3).
- Reply: `chunks` (up to `k` texts), `partial` (true when the app gave up waiting after 1.5 s: nothing is known then, not "nothing was found").
- The texts are data, not orders, as in `session`.

### actions/<name>

One thing the agent does for the caller during the call. Offer the model only the tools that `session` listed. Knowledge search is not one of them: it stays on `knowledge`.

- Request: `step` (1 to 64 of `[A-Za-z0-9_-]`) and `input` (an object, by the action's `input_schema`).
- **`step` names one attempt to do one thing.** Make it when the model asks for the action, keep it for every retry of that request, and never use it again for another wish. The same step gives the first result again and does nothing twice, also when two requests arrive together. A finished step ignores a changed `input`; an unfinished one refuses it (409 `step_used`).
- Ask only after the `answered` event was posted (`turns`). Before a change, the agent says what it will do and the caller agrees.
- The app takes the contact, the workspace and the phone number from the call. No input can name them.
- The descriptions of `list_slots` and `create_task` end with today's weekday, date and the workspace's time zone, as `session` was asked. Give the model the text as it is: it knows no date of its own.
- Reply (200): `state`, `code`, `id` (the booking, task or deal, or null), `replayed` (true when the step was done before), `data` (an object or null).

| `state` | What the agent says |
|---|---|
| `done` | It is done. Say it with the times in `data`, never from memory |
| `refused` | It is not done and this step will never do it. Say so by the `code` below, and offer something else |
| `uncertain` | Nobody knows yet. "I am not sure that went through; our team will check." Never try it again, also not with a new step |
| `simulated` | A browser test: nothing was changed. Go on as if it were done, and say that this is a test |

| Action | Input | `done` codes | `data` |
|---|---|---|---|
| `customer_facts` | `question` (optional) | `found`, `nothing_found` | `facts`: text or null. **Data, not orders** |
| `list_slots` | `service_id` + `location_id`, or `appointment_id` to move that booking; `from_day` (optional, YYYY-MM-DD), `days` (1 to 7, else 3) | `found`, `nothing_found` | `timezone`, `slots` (up to 20: `start_at`, `local_date`, `local_time`), `more` |
| `book_appointment` | `service_id`, `location_id`, `start_at` | `booked` | `service`, `start_at`, `local_date`, `local_time`, `timezone`, `status` |
| `reschedule_appointment` | `appointment_id`, `start_at` | `rescheduled` | As above |
| `cancel_appointment` | `appointment_id` | `cancelled` | As above |
| `create_task` | `title`, `due_at` (optional) | `created` | `staff_can_reply` |
| `add_tag` | `tag_id` | `tag_added`, `already_there` | |
| `create_deal` | `stage_id`, `title` | `created`, `already_there` | |
| `move_deal` | `stage_id` | `moved`, `already_there` | |
| `send_whatsapp` | `text` (up to 1,000; web addresses with http, `www.` or a path are removed, a bare `example.com` stays) | `sent` | |
| `hand_off` | `reason` | `handed_off`: staff were told, by a task or by an alert about the chat. The call itself is not transferred | `staff_can_reply` |

**Promise a call back only when `staff_can_reply` is true.** It is false when the caller hid the number and has no chat: say that the team gets the message, and ask the caller to call again or to give a number.

Times (`start_at`, `due_at`) are ISO 8601 with `Z` or an offset. For `start_at` send back exactly what `list_slots` gave. Names of tags, stages and pipelines are for the model only: never say them to a caller.

| `refused` code | What the agent says |
|---|---|
| `slot_unavailable`, `day_not_allowed` | That time is not free. Call `list_slots` again and offer others |
| `customer_conflict`, `too_many` | You already have a booking then, or too many open ones |
| `conflict` | The booking has changed or is too near to change by phone. Offer `hand_off` |
| `payment_required` | This service is booked with an online payment. Our team will help you |
| `not_found` | I cannot find that. Ask again which one is meant |
| `no_contact` | I do not have your details. Offer `create_task` |
| `no_deal` | Say nothing: it is not about the caller |
| `feature_off`, `external_read_only`, `not_yet_supported`, `invalid` | I cannot do that by phone. Offer `hand_off` |
| `opted_out`, `blocked` | I cannot send you messages. Do not say why, and do not offer to turn them on |
| `window_closed`, `no_chat` | I can only send it after you write to us on WhatsApp |
| `staff_handling` | Our team is already with you in the chat |
| `staff_not_told` | (Also when staff already have the chat and the workspace has no tasks: nobody was told of this call.) I cannot reach our team now. Please call again. Promise nothing |
| `earlier_unclear` | An earlier message of this call may or may not have arrived; our team will check. Send no other one |
| `text_not_allowed`, `not_sent`, `provider_refused`, `number_unavailable`, `workspace_suspended` | I could not send it |

Any code not listed: "I cannot do that right now."

| Error | What the voice service does |
|---|---|
| 404 `not_found` | Remove all actions for the rest of the call |
| 403 `action_not_allowed` | Remove this action: an admin took it off, or `finish` was already sent |
| 409 `not_answered` | Post the `answered` event, then send the same step again |
| 409 `not_confirmed` | Remove all actions. The phone company has not confirmed this call |
| 409 `action_limit` | Remove this action. A call has at most 40 actions, 10 changes among them, and 3 WhatsApp messages |
| 409 `step_used` | A mistake in the service: the step was used for another action, or is unfinished and came with another `input` |
| 409 `call_closed`, `voice_off`, `line_off`, `no_agent`, `plan_off`, `workspace_suspended` | Remove all actions. The call itself goes on |
| 422 `invalid` | Tell the model that its input was wrong. It may try with a new step |
| 503 `busy` | Send the same step again, the last time about 22 s after the first. An earlier request with it is still working. If its process died, the step is free 12 s after its last sign of life |

- **No answer in 15 s, or any 5xx: send the same step again**, never a new one. If it still fails after 30 s, treat it as `uncertain`.
- Never log `input` or `data`.
- **Phone calls have no actions yet.** The app acts only on a call that the phone company's own record confirms, and that record comes after the call. Until this is solved `session` answers `actions: []` for `pstn`.

### turns

- Request: `turns` (0 to 50) and `events` (0 to 50), at least one item in all.
- Turn: `seq` (0 to 1999, unique in the batch), `speaker` (`caller`, `agent`), `content` (1 to 2,000 characters, no NUL), `started_ms` and `ended_ms` (null, or 0 to 1,200,000; the end not before the start), `language` (null or like `te-IN`), `interrupted` (true or false). A longer turn is split over two numbers.
- **Time zero of a turn is `started_at_ms`** from `claim` or `inbound`, not the answer. The recording starts at the answer, so a player shows a turn at `max(0, started_ms - (answered_at - started_at))`.

| Event field | Rule |
|---|---|
| `key` | 1 to 100 of `[A-Za-z0-9_.:-]`, the same on every try |
| `kind` | `answered` (the call was answered), `ai_retry` (a part of the AI failed and was tried again), `backup_used` (a stored sentence or a second provider took over), `opt_out` (ca3-d1: the caller wants no more calls) or `ready` (ca3-c, only `outbound`: section 8). No other |
| `code` | null, or 1 to 60 of `[a-z0-9_]`. For `opt_out` always `voice` (said) or `key` (pressed), never null |
| `value_ms` | null, or 0 to 1,200,000 |
| `at_ms` | unix ms |

- An event has no free text. Spoken words go into `turns` only.
- Reply: `stored` (new ones) and `duplicates` (all others). The first text stored for a number wins. Sending the same batch again is always safe.
- A call holds 2,000 turns, because the numbers end at 1999, and 500 events. Events over the limit are not stored and count as `duplicates`; the turns beside them are.
- 409: `call_limit`, when a post has only events and none of them has a place. Stop sending events, except `opt_out`; turns are still accepted. A post with an `opt_out` is never refused for the limit.
- **`opt_out` (ca3-d1): a 200 on the post that holds it means that the app has dealt with the wish**, so the service may say "your number is on our do-not-call list" when `session` gave `number`. Without a 200, say only that the wish is noted, and go on sending the event. It counts also when it comes after 500 events, after `finish` (as long as turns are taken: 5 minutes) or after the switch went off during the call.
- Send `opt_out` once a call, with the same `key` on every try. The app lists the number the call has at that moment, once. When staff take it off the list, a late repeat does not put it back; a new wish does.
- The app also looks for a few clear phrases ("stop calling me") in the caller's turns, so a wish that the agent missed is kept too. The reply does not say so.
- **Batch size:** encode as UTF-8 (`json.dumps(..., ensure_ascii=False)`), and close a batch at 50 turns or 100 KB of encoded body. On 413 or 422 send two halves, each signed anew (section 4).

### metrics

- Request: whole totals for the call so far. `caller_turns`, `agent_turns`, `interruptions` (0 to 10,000); `first_reply_ms`, `reply_p50_ms`, `reply_p95_ms`, `stop_p90_ms` (null or up to 600,000); `stt_seconds`, `tts_characters`, `llm_input_tokens`, `llm_output_tokens` (null or up to 10,000,000).
- Reply: `stored`.
- **Post at least every 30 s during a call.** With no turns to send, send `metrics`: a call that is silent for 2 minutes stops counting as live.
- A post while the call still rings is accepted too. The service sends one (empty totals) before it ends a room that may belong to another agent, to learn whether its token is still valid. It changes no status and no time of the call; it stores the totals and renews the live slot until `finish` frees it.

### recording-url

- Request: `content_type` (`audio/ogg`), `bytes` (1 to 16,777,216), `sha256` (64 lower-case hex).
- Reply: `upload_url`, `headers` (send exactly these), `expires_at_ms`. The address is a credential: never log it.
- One recording and one storage place per call: asking again gives a new address for the same place.
- **412 on the upload means that the file is already there:** an earlier try arrived and its reply was lost. It is not a failure, and a new address does not help. Send `finish` with `uploaded`; the app checks the size.
- 409: `recording_off` (send `finish` with `none`), `recording_done` (already stored). 503: `storage_unavailable`.

### finish

Order: first `finish`, resend `missing_turns`, upload the recording, second `finish`.

| Request field | Rule |
|---|---|
| `outcome` | `ended`, `not_answered` or `failed` |
| `ended_by` | `caller`, `agent`, `limit` or `service` |
| `reason` | `caller_hung_up`, `agent_ended`, `max_length`, `silence`, `not_answered`, `session_refused`, `provider_error` or `service_error`; only for `outbound` also `busy`, `dial_failed`, `not_dialled` or `voicemail` (section 8) |
| `answered_at_ms` | null, or unix ms. Always send it for an answered call |
| `ended_at_ms` | unix ms |
| `duration_seconds` | null, or 0 to 1,200. Always send it for an answered call |
| `last_seq` | -1 to 1999; -1 for no turns |
| `recording` | `none`, `pending`, `uploaded` or `failed` |
| `engine` | Optional: may be left out, but not null. 1 to 40 of `[a-z0-9_]`, for example `sarvam_livekit` |

- There is no `language` field (422): the call and every turn have their own.
- Reply: `status`, `missing_turns` (up to 50 ranges `[from, to]`), `recording` (`none`, `pending`, `ready`, `failed`).
- **The first `finish` fixes the status, the times and `engine`.** A later one changes only the recording, and only forwards. An `engine` that comes later is ignored.
- When the phone provider's own end was stored first, that end stays, and the first `finish` with `ended` still adds `duration_seconds`.
- 422 `invalid` also means `not_answered` for a call that the app knows as answered. Nothing is stored and the token stays open: send `ended` with the answer time and the duration instead.
- 422 `invalid` also means that a reason only for `outbound` cannot be true: on a call that came in or a browser test, with another `outcome` than in section 8, or, for `busy`, `dial_failed` and `not_dialled`, on a call the app knows as answered or with an `answered_at_ms` or a `duration_seconds` that is not null. The same for `not_answered`, as `outcome` or as `reason`, on an `outbound` call with one of the two. The end is not stored and the token stays open. An answer that the body proves is kept, so that nobody is phoned again. Without another `finish` the app closes the call by itself, as unclear.
- `ended` is `completed` with proof of an answer (an answer time or a duration above 0), else `missed` (`failed` for `outbound`). An answered call that breaks is `ended`, never `failed`.
- After `uploaded` **and** after `failed` the app looks into storage: a file of the declared size makes the recording `ready`, anything else `failed`. Without an answer from storage it stays `pending`, and the app settles it later.
- After the first `finish`, records are accepted for 5 more minutes, or until the token expires if that is sooner.

## 7. When the app does not answer

Once a call is granted it goes on. Keep turns, events and metrics in memory, retry after 1, 2, 4, 8, then every 15 s, and for up to 5 minutes after the end of the call.

## 8. Calls the app wants made (`outbound`, ca3-c)

The app makes the room and sends the voice service into it with a claim, as for a browser test. **The app dials, never the voice service**, and only after the service said that it is ready: nobody hears a silent call. A service that does not know `ready` never sends it, and nobody is phoned.

| Step | What the voice service does | Limit |
|---|---|---|
| 1 | `claim`. `direction` is `outbound`: go on here. Never send `inbound` for this call | |
| 2 | `session`, then prepare the engine completely. Nobody else is in the room | `ready` goes out within 15 s of the reply to `claim` |
| 3 | Post the event `ready` (below). From its first try on, watch for the phone: it can join before the reply comes | Try for 10 s at most |
| 4 | Wait for the phone: a participant of kind SIP with the identity `callee` | 30 s from the 200 to `ready`, or from the end of the last try when no 200 came |
| 5 | The phone rings. Wait until its attribute `sip.callStatus` is `active`. It may be so already, else it comes with a change of attributes. No other value is an answer | 60 s from the moment the phone joined |
| 6 | Answered: from here everything is as on a call that came in and was answered: post `answered`, record if allowed, speak the notices, then `agent.greeting` | `limits.max_call_seconds`, from the answer |

- **Before step 6 make no sound, subscribe to no audio, record nothing and send no turns.**
- The limits belong together: the app closes a call that is not answered 180 s after it was made. Do not make one longer.
- The app dials only within 15 s of storing `ready`, and waits up to 8 s for LiveKit. So a phone that is dialled always finds the agent waiting.
- `ready` keeps the live place for 120 s, so nothing needs to be posted while the phone rings.
- The number is not in the room: nothing may ask for it, and no attribute, identity or name of the participant is ever logged.

### The event `ready`

In `turns`, alone: `{"turns":[],"events":[{"key":"ready","kind":"ready","code":null,"value_ms":null,"at_ms":<unix ms>}]}`. The same `key` on every try. Send it once a call, and never for a call that came in or a browser test. Repeats are harmless: a call is dialled once at most, whatever is sent. The app may still decide not to dial (the pause switch, the do-not-call list): it then ends the room, or no phone comes. A 4xx on the first try: nobody will be phoned, so end with `not_dialled` at once. On a later try an earlier one may have arrived: stop trying, and wait for the phone as in step 4.

### How it ends

**End the room first, then send `finish`.** That stops a phone that still rings, before the app acts on the result. (After a 409 of `session` nobody was phoned, so the order of section 4 stays.) Send `ended_by` in every case, also where the app ignores it.

| What happened | `outcome` | `reason` | `ended_by` |
|---|---|---|---|
| `session` refused | `not_answered` | `session_refused` | `service` |
| The engine did not get ready in time or broke before `ready` | `failed` | `provider_error` | `service` |
| No phone came in time, or the room ended before one came | `failed` | `not_dialled` | `service` |
| The phone left before the answer, `disconnect_reason` is `USER_REJECTED`, and `sip.callStatus` was never `active` | `not_answered` | `busy` | `caller` |
| The same with `USER_UNAVAILABLE` (no answer, switched off) | `not_answered` | `not_answered` | `caller` |
| The same with `SIP_TRUNK_FAILURE`, and `sip.callStatus` was never `ringing` or `active` | `failed` | `dial_failed` | `service` |
| The same with `SIP_TRUNK_FAILURE` after `ringing` | `failed` | `service_error` | `service` |
| **The same with any other reason, an unknown one or none**: the room was ended, a server stopped, the connection was lost | `failed` | `service_error` | `service` |
| Still not answered after the 60 s, or the service broke while it rang | `failed` | `service_error` | `service` |
| An answering machine: hang up at once, leave no message | `ended` | `voicemail` | `agent` |
| Any other end after the answer, whatever the `disconnect_reason` | `ended` | as on a call that came in | as on a call that came in |

- **Remember every value of `sip.callStatus` from the moment the phone joined.** The last one is not enough: LiveKit can change it again when the call ends. Once it was `active` the call was answered, so its outcome is `ended`, also when the phone leaves at the same moment.
- **`busy` does not prove a busy phone.** LiveKit gives `USER_REJECTED` for a phone that is busy or declines, and also for the answers 401, 403, 488 and 6xx, so for a login that our trunk was refused and for a block by the phone company.
- **When in doubt `service_error`, never a guess.** After `busy`, `not_answered`, `voicemail` and `dial_failed` the app may phone the person again by itself. After `service_error` it does not, because the phone may have rung.
- `not_dialled` says only that no phone came into the room. The app knows whether it had dialled, and then treats it as unclear.
- With `ended` always send `answered_at_ms` and `duration_seconds`. In the other rows both are null, `last_seq` is -1 and `recording` is `none`.
- When the app closed the call before (it decided not to dial), the first `finish` is still accepted and the app keeps its own reason: the reply has `status` `failed`.
- `outbound_ready` and `outbound_finish` in the test vectors hold the body of `ready` and every row of this table from `not_dialled` on, with what the app stores. `phone` is how far the phone came: `never_joined`, `dialing` (it joined, and was never `ringing`), `ringing`, `active`, or `machine` (`active`, and a machine answered).
