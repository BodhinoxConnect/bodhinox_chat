# Voice service

Answers inbound phone calls and the browser test call, and talks on the calls the app makes, for Bodhinox Chat: Python 3.13 with LiveKit
Agents 1.9.6 and Sarvam, run in LiveKit Cloud, Mumbai (`ap-south`). The app does not deploy this folder.

It holds no database, storage, Plivo or Meta key: one shared secret for the app
(`docs/voice-internal/voice-internal-v1.md`) and one Sarvam key. No agent answers a call the app
has not granted. This service never dials.

## When the app phones somebody

Section 8 of the contract. The job comes with a claim, and `direction` in its reply is `outbound` (`call._dial_steps`).

- Session and engine are prepared first, then `ready` is posted, and only then the app dials. The phone joins as
  `callee` within 30 s and is picked up within 60 s, when `sip.callStatus` is `active`. Before that there is no
  sound, no subscription, no recording and no turn. After it everything is as on a call that came in.
- A phone that leaves unanswered: `sip.unanswered()` knows three reasons of LiveKit. Any other one, or none, is
  `service_error`, because the phone may have rung and the app must not phone again by itself. So is a trunk failure
  after `ringing`, and every reason after `active`.
- The room is ended before `finish`, so no phone rings on. When that fails, `finish` waits up to 40 s for the next tries. Goodbyes and the first lines of the prompt have their own form.
- LiveKit's own detection (`AMD`, `engine.detect_machine()`) listens beside the talk for 25 s, on the words the session
  hears anyway and with a second client of the same Sarvam model. A sure answering machine ends the call at once as
  `voicemail`, without a message; it may have recorded the first words of the notice. A person never waits for it, and
  "unsure", an error or no answer in time means a person. `who_answered` in the log says what it found.
  A machine is ignored (`machine_ignored`) after two turns of the person, a wish for no more calls or an `end_call`.
  `VOICE_MACHINE_DETECTION=off` switches it off.

## When no agent may answer

A refusal of `inbound` can hold a `fallback`: a message, or a forward to a tested staff phone. `call.py` then plays
the app's words (`_play_fallback`) without a model, hearing, recording or any post, and ends the room within 45 s.
A refusal without a usable `fallback` ends the room unanswered.

- The sound is made while the phone still rings. No sound: the call is not answered.
- A forward is one `TransferSIPParticipant` to `sip:+<number>@<VOICE_SIP_TRANSFER_DOMAIN>`, 25 s of ringing or less
  when the message after it would not fit into the 45 s. It has its own API client: the usual one repeats a
  request after an error, and the staff phone could ring twice.
- Without the setting, or when the caller was already on the line with a crashed agent, there is no transfer
  and the caller hears `failed_text`.
- Another agent in the room is never talked over. A crashed one disappears late, so it is waited for, 25 s at most;
  then the message is played when it still fits in whole, and nothing is transferred. When the other one stays, the
  room is ended after 43 s: the app gives a fallback only to a call that no agent was granted.

## Actions during a call

The model gets one tool for each action that `session` lists, and none when the list is empty: then
prompt, tools and requests are those of a call without actions. This service has no switch of its own.

- `app_client.act()` sends one action: 15 s a try, 30 s in all, one `step` for every try. `call.act()`
  decides what may start and which tools go after an error; `prompt.py` holds the words for each result.
- The tool answers at once, as `look_up` does, and the result comes later as a note in the conversation. So
  an interruption cannot cancel an action. While it runs the agent says every 6 s that it takes longer.
- When the model ends the call while an action runs, the goodbye waits until the result was told.
  When the action was not done, or the caller speaks meanwhile, the call goes on instead.
- One change at a time; internal ones (tags, deals) are counted apart. The same request again while it runs, or right after it was done, sends nothing.
  After `uncertain` that action is taken away for the rest of the call.
- A change that still runs when the call ends is finished before `finish` is sent, for at most 45 s.
- That the agent repeats the details and gets a yes is a rule in the prompt. Code does not check it.

## When the caller wants no more calls

Only when `session` holds `opt_out`: `number`, or `hidden` for a caller without a number. Without it there is no
tool, no key and no word about it in the prompt.

- The model gets the tool `stop_calls`. It says nothing itself: `call.stop_calls()` puts the event `opt_out` into the
  queue at once, so neither a slow app nor the end of the call loses it, and the call goes on. One event a call.
- Code speaks the answer. "I have put your number on our do-not-call list" only after the app took that event
  (`queue.took()`, 5 s at most); otherwise that the wish was noted, or that the number cannot be seen.
- Key 9 is the same wish: the first 9 only brings the question to press 9 again. The second counts from the first
  sound of that question until 10 s after its end; any other key cancels it. A 9 counts only when no other key,
  also no other 9, comes 1.5 s before or after it: people type card numbers and codes. Keys count only from the
  caller and after the notice, and no key is kept or logged.
- `opt_out_lost` (ERROR) in the log: the app refused the wish or could not be reached in time. Nothing else is left
  of it, so staff must find the call by `call` in that line and add the number by hand.
- The answer and the question stop in time for the goodbye of the time limit.
- `stop_calls` and `end_call` in one reply: the caller hears the answer, and the call does not end yet.

## What the agent knows and asks

`session` may send short summaries of earlier calls (`memory`) and what the business would like to know
(`capture_goals`), both fenced as information, and the workspace's date (`today`). A missing or unreadable
one means none, and the call goes on. The read-back forms in `prompt.py` are those of `docs/voice-internal/read-back.json`: the app believes no other.

## How it hears and speaks

`language_pack.py` tells the model how to write amounts, times, dates and codes, only for the languages of the
call; the voice reads them by itself. `session` may send names of the business (`words`). They help the hearing
(as many as the provider takes) and never enter the prompt.

`spoken.py` changes only what the voice gets: a listed name as `say` spells it, and a phone number or a code digit
by digit. Five digits count as a code only after a word such as PIN or order. With a word about money or a count
near it a number stays as written: a misread price does more harm than a misread code. Amounts, dates, times and
decimals stay. The two notices are never changed, and the stored turn keeps the original text. An error there
speaks the original text (`spoken_failed` in the log). `plugin_part_missing`: an upgrade removed a private part of
the Sarvam plugin or of LiveKit that `engine/sarvam_livekit.py` uses; calls go on without it.

`tests/spoken_table.json` holds 200 sentences per language for a native listener. This makes the sound files. It
costs money, so only the owner runs it, with `SARVAM_API_KEY` set and `voice_service`'s packages installed:

```sh
python tests/speak_table.py <folder outside the repository> [hi-IN]
```

## Tests

From the repository root (the tests also read `docs/voice-internal/`). Git Bash on Windows needs
`MSYS_NO_PATHCONV=1` in front of the run command and `$(pwd -W)` for `$PWD`.

```sh
docker build -q --target test -t voice-ca1c-test services/voice && docker run --rm -v "$PWD:/repo" -w /repo/services/voice voice-ca1c-test python -m pytest -q
```

`tests/golden/` holds whole prompts, word for word. After a wanted change of `prompt.py` run the prompt tests
with `-e UPDATE_GOLDEN=1` in `docker run`, and read the difference before you commit it.

Lint and type check: replace `python -m pytest -q` with `ruff check .` or `mypy`. Image:
`docker build -t voice-service services/voice`. On a pull request that touches this folder or
`docs/voice-internal/`, `.github/workflows/voice-service.yml` runs all four and reports known package
problems. No test reaches LiveKit, Sarvam, Plivo or the app.

## Layout

| Path | Content |
|---|---|
| `voice_service/main.py`, `call.py` | The LiveKit job; the order of one call and every way it ends |
| `voice_service/engine/` | The adapter and the Sarvam engine |
| `voice_service/app_client.py`, `signing.py`, `queue.py` | Signed requests to the app; turns, events, batches |
| `voice_service/prompt.py`, `language_pack.py`, `spoken.py` | What the model is told; what the voice gets |
| `voice_service/recorder.py`, `upload.py` | Two-channel Ogg Opus made in memory; upload |
| `voice_service/quiet_logs.py` | Logs hold no spoken text, number, room name or token |

## Settings

`.env.example` lists them. In LiveKit Cloud they are agent secrets, typed in by the owner. The process
stops at start when one is missing or wrong. Never set `SENTRY_DSN` or a log-drain secret there.

## Deploy

By hand, from this folder, by the owner or on the owner's word. The order with the app, the secrets, the
dispatch rule, rollback and a key change are in `docs/deployment/railway.md` ("Voice service"); the live
tests are in `docs/testing/voice-live-line.md`.

```sh
lk agent create --region ap-south --secrets-file=<file outside the repository>   # once; the region cannot change later
lk agent deploy      # later versions; change voice_service/version.py first
lk agent rollback    # paid plans
```

## Packages

`requirements.txt` and `requirements-dev.txt` pin every package with hashes; `pyproject.toml` holds tool
settings only. `livekit-agents` stays below 2. To change a version, edit the lists below and run this in a
`python:3.13-slim` container (`pip install pip-tools==7.7.0`), in this folder:

```sh
printf '%s\n' livekit-agents==1.9.6 livekit-plugins-sarvam==1.9.6 livekit-plugins-krisp==0.5.6 aiohttp==3.14.5 av==19.1.0 numpy==2.5.5 > /tmp/runtime.in
printf '%s\n' "-c $PWD/requirements.txt" pytest==9.2.0 pytest-asyncio==1.5.0 ruff==0.17.8 mypy==2.5.0 pip-audit==2.10.1 > /tmp/dev.in
pip-compile --generate-hashes --strip-extras --no-header --no-annotate -o requirements.txt /tmp/runtime.in
pip-compile --generate-hashes --strip-extras --no-header --no-annotate --allow-unsafe -o requirements-dev.txt /tmp/dev.in
```
