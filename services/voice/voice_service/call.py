"""One call from start to end (design 3.1): the order, prepare(), the answer, and how it ends.

A call the app wants made (ca3-c, section 8 of the contract) comes with a claim, as a browser test does. The
app dials, after `ready`; _dial_steps() waits until the phone is picked up. Then all is as on a call in.

The granted-before-answer rule: steps 1 to 7 sit in prepare(), which gives a ReadyCall or a Refusal. answer()
is the
only place that subscribes to the caller or lets the engine publish, and it takes a ReadyCall. So no code path
answers
without the app's grant and a checked session. Two other places let the engine speak: the "sorry" sentence of
a takeover, where the caller is on the line already, and _play_fallback(), which plays the words of the app's
own refusal (ca3-b) without a model, hearing or recording.

This file knows no LiveKit and no Sarvam: the room and the engine come in through engine/base.py.
"""

import asyncio
import contextlib
import json
import logging
import math
import re
import time
from collections import deque
from collections.abc import Callable, Coroutine, Mapping
from dataclasses import dataclass, replace
from typing import Any, Literal

from . import phrases, prompt, signing
from .app_client import (
    TOKEN_CODES,
    ActionReply,
    AppClient,
    AppError,
    Fallback,
    Grant,
    NoReply,
    Refused,
    SessionInfo,
)
from .ending import EndCallRule as _EndCallRule
from .ending import end_room, keep_hanging_up
from .engine.base import (
    LANGUAGES,
    READS,
    UNSPOKEN,
    Acted,
    Caller,
    CallRoom,
    CallSettings,
    Engine,
    EngineNotReady,
    FixedLine,
    Gone,
    Language,
    Part,
    Speaker,
    Turn,
    Usage,
)
from .limits import (
    BROWSER_JOIN_SECONDS,
    ENGINE_SECONDS,
    FIND_CALLER_SECONDS,
    GOODBYE_BEFORE,
    MACHINE_SECONDS,
    PHONE_ANSWER_SECONDS,
    PHONE_JOIN_SECONDS,
    RING_LIMIT,
    RINGING_TIMED_OUT,
    WRAP_UP_BEFORE,
    SilenceRule,
    TimeLimit,
    percentile,
    ring_start,
)
from .opener import build_opener, play_opener
from .queue import OPT_OUT, CallQueue
from .quiet_logs import log_event, log_header_names, set_call
from .recorder import Recorder
from .sip import SipFieldsMissing, already_active, inbound_fields, unanswered
from .upload import SAVE_SECONDS, CallEnd, Put, http_put, save_call
from .voices import clamp_speed, pick_chat_model, pick_voice

SORRY_SECONDS = 2.0  # after a takeover that cannot go on: the "sorry" sentence, or no words
LAST_WORD_SECONDS = 0.5  # the last word is still on its way to the phone
STOP_SECONDS = 1.0
START_SECONDS = 5.0  # the engine's start after the answer; a caller never waits longer in silence
ASK_SECONDS = 2.0  # is the call still ours? Asked only when that is in doubt
FAILURES_IN_A_ROW = 3  # of the model, or breaks in the hearing; then a goodbye
HEARING_AWAY_SECONDS = 5.0  # three breaks can come within a second; the hearing gets this long to return
LOOK_UPS_A_MINUTE = 10  # the app allows 30
ANSWERED_SECONDS = 5.0  # the app acts only once it knows that the call was answered
# Before `finish` of a call we made, for a room that could not be ended. With 109 s to the end of the ringing
# and 9 s for the first tries that is 158 s at most, but from the claim: the app counts its 180 s from the
# moment it made the call. So `finish` can come after the app has closed the call; it accepts a late one.
ROOM_END_SECONDS = 40.0
LAST_ACTION_SECONDS = 45.0  # an action that still runs at the end: its own 30 s, and room for `answered`
STOP_KEY = "9"
KEY_ALONE_SECONDS = 1.5  # no other key this long before and after a 9 that counts
KEY_AGAIN_SECONDS = 10.0  # for the second press, counted from the end of the question
WISH_SECONDS = 5.0  # for the app to take the wish for no more calls, before the caller gets an answer
GOODBYE_WAIT_SECONDS = 90.0  # for an action and its result, when the model ended the call meanwhile
# A refused call (ca3-b). The contract gives the fallback 45 s in all; the last 2 s are for ending the room.
FALLBACK_SECONDS = 43.0
FALLBACK_SOUND_SECONDS = 8.0  # to make the sound; the phone still rings
OTHER_AGENT_SECONDS = 25.0  # for a crashed agent to disappear; less when the message would not fit after it
TRANSFER_RING_SECONDS = 25.0
TRANSFER_RING_LEAST = 5.0  # with less time left nobody could answer, so no transfer is tried
TRANSFER_REPLY_SECONDS = 1.5  # LiveKit's answer after the ringing
LAST_MESSAGE_SPARE = 1.5  # sound can take a little longer to play than its length
# After these codes no action works in this call any more, or only the one that was asked for.
NO_ACTIONS = frozenset(
    ("not_found", "not_confirmed", "call_closed", "voice_off", "line_off", "no_agent", "plan_off")
    + ("workspace_suspended", *TOKEN_CODES)
)
NO_SUCH_ACTION = frozenset(("action_not_allowed", "action_limit"))
MIN_SILENCE_SECONDS = 2.0
MAX_DURATION_SECONDS = 1200

_CLAIM = re.compile(r"bvc_[A-Za-z0-9_-]{43}")


class SessionInvalid(Exception):
    """The `session` reply fails a check of design 3.4. The call is not answered."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Refusal:
    """The call is not answered, or a takeover cannot go on (design 3.5)."""

    code: str  # for the log
    then: Literal["end_room", "leave"]
    end: CallEnd | None = None  # the `finish` to send. None: there is no token, or the table says none
    say_sorry: bool = False
    fallback: Fallback | None = None  # what the caller hears or gets first


@dataclass(frozen=True)
class ReadyCall:
    """Granted by the app, with checked settings and an engine whose opener is ready as sound."""

    grant: Grant
    settings: CallSettings
    caller: Caller
    takeover: bool


@dataclass(frozen=True)
class _Decision:
    reason: str
    ended_by: Literal["caller", "agent", "limit", "service"]
    then: Literal["end_room", "leave"] = "end_room"
    finish: bool = True
    spoke: bool = False  # a goodbye was just said


class _NoSound:
    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None:
        pass

    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None:
        pass


def read_claim(metadata: str | None) -> str | None:
    """The claim of a browser test, or of a call the app wants made, from the job metadata
    {"v":1,"claim":"bvc_..."}. None: a phone call that came in."""
    try:
        data = json.loads(metadata or "")
    except ValueError:
        return None
    claim = data.get("claim") if isinstance(data, dict) and data.get("v") == 1 else None
    return claim if isinstance(claim, str) and _CLAIM.fullmatch(claim) else None


def read_session(info: SessionInfo, grant: Grant) -> CallSettings:
    """The checks of design 3.4. Raises SessionInvalid; logs voice_unknown and model_unknown."""
    if not info.ai_text.strip():
        raise SessionInvalid("notice_missing")
    if info.recording_enabled and not info.recording_text.strip():
        raise SessionInvalid("recording_notice_missing")
    if info.language not in LANGUAGES:
        raise SessionInvalid("language_unknown")
    language: Language = info.language
    others: list[Language] = []
    for other in info.switch_languages:
        if other in LANGUAGES and other != language and other not in others:
            others.append(other)
    voice, voice_known = pick_voice(info.voice_name, language)
    if not voice_known:
        log_event("voice_unknown", level=logging.WARNING)
    chat_model, model_known = pick_chat_model(info.chat_model)
    if not model_known:
        log_event("model_unknown", level=logging.WARNING)
    recording_text = info.recording_text if info.recording_enabled else None
    outbound = grant.direction == "outbound"
    return CallSettings(
        channel="web_test" if grant.channel == "web_test" else "pstn",
        agent_name=info.agent_name,
        instructions=info.instructions,
        greeting=info.greeting,
        language=language,
        switch_languages=tuple(others),
        voice_name=voice.name,
        speed=clamp_speed(info.speed),
        formality=info.formality,
        chat_model=chat_model,
        ai_text=info.ai_text.strip(),
        recording_text=recording_text,
        recording_max_bytes=info.recording_max_bytes,
        max_call_seconds=grant.max_call_seconds,  # the length of the grant counts (3.13)
        silence_seconds=max(MIN_SILENCE_SECONDS, info.silence_seconds),
        knowledge_pack=info.knowledge_pack,
        knowledge_cut=info.knowledge_cut,
        actions=info.actions,
        today=info.today,
        goals=info.goals,
        earlier_calls=info.earlier_calls,
        words=info.words,
        opt_out=info.opt_out,
        outbound=outbound,
        opener=build_opener(info.ai_text, recording_text, info.greeting, language),
        saved=(
            phrases.phrase(phrases.GOODBYE, language, voice.gender, outbound),
            phrases.phrase(phrases.SORRY, language, voice.gender),
        ),
    )


class Call:
    """run() is the job's main function; save() runs in on_session_end. One job is one Call."""

    def __init__(
        self,
        room: CallRoom,
        app: AppClient,
        engine: Engine,
        *,
        metadata: str | None = None,
        clock: Callable[[], float] = time.time,
        log_sip_headers: bool = False,
        detect_machines: bool = True,
        make_recorder: Callable[[int], Recorder] | None = None,
        put: Put = http_put,
    ) -> None:
        self._room = room
        self._app = app
        self._engine = engine
        self._metadata = metadata
        self._clock = clock
        self._log_sip_headers = log_sip_headers
        self._detect_machines = detect_machines
        self._make_recorder = make_recorder or (lambda max_bytes: Recorder(max_bytes, clock=clock))
        self._put = put
        self.instance_id = signing.new_nonce()  # step 1: one id per job, the same for every try
        self.end: CallEnd | None = None  # what `finish` will say; None: no finish
        self._grant: Grant | None = None
        self._settings: CallSettings | None = None
        self._queue: CallQueue | None = None
        self._recorder: Recorder | None = None
        self._caller: Caller | None = None
        self._caller_seen = asyncio.Event()
        self._takeover = False
        self._outbound = False  # the app dials this call
        self._answered_at_ms: int | None = None
        self._answered_sent = False
        self._joined_at = 0.0
        self._ring_from = 0.0
        self._ring_ends: float | None = None
        self._notice_ended_at: float | None = None
        self._language: Language = "en-IN"
        self._silence: SilenceRule | None = None
        self._limit: TimeLimit | None = None
        self._end_rule = _EndCallRule()
        self._caller_starts = 0  # how often the caller began to speak, or a turn of the caller was stored
        self._caller_speaking = False
        self._end_asked = False  # by the model
        self._decision: _Decision | None = None
        self._decided = asyncio.Event()
        self._tasks: set[asyncio.Task[None]] = set()
        self._speaking = asyncio.Lock()
        self._model_failures = 0
        self._hearing_breaks = 0
        self._hearing_broke_at = 0.0  # the first break of the row, in loop time
        self._hearing_lost = False
        self._looking = False
        self._look_ups: deque[float] = deque()
        self._actions: set[str] = set()  # the names that may still be used
        self._acting: dict[tuple[str, str], asyncio.Task[Acted]] = {}  # by name and input
        # The newest change that was done, apart for spoken and for internal ones (True).
        self._last_change: dict[bool, tuple[tuple[str, str], Acted]] = {}
        self._input_was_wrong = False
        self._answered_known = False
        self._wish: str | None = None  # the event "no more calls" of this call, once there is one
        self._answering_wish = False
        self._key_at = -math.inf  # when any key was pressed last, in loop time
        self._key_until = 0.0  # a 9 before this confirms; 0: the question has not begun
        self._confirms = False  # what the 9 of _lone_key means
        self._lone_key: asyncio.TimerHandle | None = (
            None  # a 9 that may still turn out to be part of a number
        )
        self._question: asyncio.Task[None] | None = None
        self._room_closed = False
        self._fallback_used = False
        self._hangup: asyncio.Task[None] | None = None

    # ---- the main function ----

    async def run(self) -> None:
        """Raises only when it is cancelled. It always ends the room or leaves it; then saving can start."""
        try:
            self._app.on_dead = self._token_dead
            ready = await self.prepare()
            if isinstance(ready, ReadyCall) and not self._app.dead:
                await self._converse(ready)
            else:
                await self._refuse(ready if isinstance(ready, Refusal) else self._dead_refusal())
        except asyncio.CancelledError:
            # LiveKit stops a main function that still runs 15 s after the job was told to end, and then lets
            # saving run. So the end is written down and the line is cut here too.
            log_event("call_cancelled", level=logging.ERROR)
            await self._broken()
            raise
        except Exception as error:
            log_event("call_failed", level=logging.ERROR, error=error)
            await self._broken()

    async def _broken(self) -> None:
        self._decide("service_error", "service")  # so nothing new starts after the tasks were stopped
        await self._stop_tasks()
        if self.end is None and self._grant and not self._app.dead:
            if self._answered_at_ms is None:
                self.end = self._make_end("failed", "service", "service_error")
            else:
                decision = self._decision or _Decision("service_error", "service")
                self.end = self._make_end("ended", decision.ended_by, decision.reason)
        await self._close_room("end_room", guarded=self._grant is None)

    # ---- steps 1 to 7 ----

    async def prepare(self) -> ReadyCall | Refusal:
        """Everything while the phone rings. Nothing here subscribes or publishes."""
        self._joined_at = self._clock()
        self._ring_from = ring_start(self._room.created_at(), self._joined_at)
        claim = read_claim(self._metadata)
        # The 17 s are for calls that came in. A claim has its own limits.
        self._ring_ends = None if claim else self._ring_from + RING_LIMIT
        steps = asyncio.create_task(self._claim_steps(claim) if claim else self._phone_steps())
        gone = asyncio.create_task(self._caller_leaves())
        late = asyncio.create_task(self._rings_too_long())
        try:
            await asyncio.wait({steps, gone, late}, return_when=asyncio.FIRST_COMPLETED)
            if steps.done():
                result = steps.result()
                if isinstance(result, Refusal) or not gone.done():
                    return result
            if gone.done() and self._outbound:
                return self._phone_left(gone.result())
            if gone.done():
                return self._connection_lost() if gone.result() == "lost" else self._caller_left()
            log_event("ring_limit", level=logging.WARNING, seconds=RING_LIMIT)
            return self._start_failure("ring_limit", "service_error", "failed")
        except Exception as error:
            log_event("prepare_failed", level=logging.ERROR, error=error)
            return self._start_failure("prepare_failed", "service_error", "failed")
        finally:
            for task in (steps, gone, late):
                task.cancel()
            await asyncio.gather(steps, gone, late, return_exceptions=True)

    async def _phone_steps(self) -> ReadyCall | Refusal:
        try:
            async with asyncio.timeout(FIND_CALLER_SECONDS):
                caller = await self._room.wait_for_caller("sip")
        except TimeoutError:
            # Neither a claim nor a SIP participant: the job ends without a post.
            log_event("no_caller", level=logging.WARNING)
            return Refusal("no_caller", "leave")
        self._caller = caller
        self._caller_seen.set()
        active = already_active(caller.attributes)
        if active:
            self._ring_ends = self._joined_at + RING_LIMIT  # already answered: the 17 s count from our join
        try:
            fields = inbound_fields(caller.attributes)
        except SipFieldsMissing:
            log_event("sip_fields_missing", level=logging.ERROR)
            return Refusal("sip_fields_missing", "end_room")
        set_call(fields["livekit_call_id"])
        try:
            grant = await self._app.inbound(fields, self.instance_id)
        except Refused as error:
            log_event("inbound_refused", level=logging.WARNING, status=error.code)
            # stale_attempt: a newer agent has this caller. Never delete its room.
            if error.code == "stale_attempt":
                return Refusal("inbound_refused", "leave")
            return Refusal("inbound_refused", "end_room", fallback=error.fallback)
        except NoReply as error:
            log_event("inbound_no_reply", level=logging.ERROR, status=error.code)
            return Refusal("inbound_no_reply", "end_room")
        self._granted(grant, active)
        if self._takeover and self._answered_at_ms is not None:
            if (self._clock() * 1000 - self._answered_at_ms) / 1000 >= grant.max_call_seconds:
                # The time limit never starts again after a crash.
                return Refusal("max_length", "end_room", self._make_end("ended", "limit", "max_length"))
        ready = await self._session_steps(grant)
        return ready if isinstance(ready, Refusal) else ReadyCall(grant, ready, caller, self._takeover)

    async def _claim_steps(self, claim: str) -> ReadyCall | Refusal:
        # The claim is swapped first, because it lives only 60 s. It works once, so a lost reply is not tried
        # again.
        try:
            grant = await self._app.claim(claim)
        except AppError as error:
            log_event("claim_refused", level=logging.WARNING, status=error.code)
            return Refusal("claim_refused", "end_room")
        if grant.direction == "outbound":
            set_call(grant.call_id)
        join_by = asyncio.get_running_loop().time() + BROWSER_JOIN_SECONDS
        if grant.direction not in ("inbound", "outbound"):
            log_event("direction_unknown", level=logging.ERROR)
            return Refusal("direction_unknown", "end_room")
        self._granted(grant, active=False)
        if grant.direction == "outbound":
            self._outbound = True
            return await self._dial_steps(grant)
        joining = asyncio.create_task(self._browser_joins())
        try:
            # The session and the engine are prepared while the person is on the way.
            ready = await self._session_steps(grant)
            if isinstance(ready, Refusal):
                return ready
            try:
                async with asyncio.timeout_at(join_by):
                    caller = await joining
            except TimeoutError:
                log_event("test_not_joined", level=logging.WARNING, seconds=BROWSER_JOIN_SECONDS)
                return Refusal(
                    "test_not_joined", "end_room", self._make_end("not_answered", "service", "not_answered")
                )
            return ReadyCall(grant, ready, caller, takeover=False)
        finally:
            joining.cancel()

    async def _dial_steps(self, grant: Grant) -> ReadyCall | Refusal:
        """The app dials only after `ready`, so nobody hears a silent call. Until the phone is picked up
        nothing is subscribed or published."""
        self._caller_seen.set()  # the end of the room counts from now on, also before a phone is there
        # At most 9 s (5 and ENGINE_SECONDS) of the 15 the contract gives until `ready` goes out.
        ready = await self._session_steps(grant)
        if isinstance(ready, Refusal):
            return ready
        joining = asyncio.create_task(self._phone_joins())
        telling = asyncio.create_task(self._app.ready(round(self._clock() * 1000)))
        try:
            await asyncio.wait({joining, telling}, return_when=asyncio.FIRST_COMPLETED)
            if not joining.done():
                if telling.result():
                    await asyncio.wait({joining}, timeout=PHONE_JOIN_SECONDS)
                if not joining.done():
                    log_event("not_dialled", level=logging.WARNING)
                    return self._start_failure("not_dialled", "not_dialled", "failed")
            telling.cancel()  # the phone is there, so the app has it
            caller = joining.result()
            try:
                async with asyncio.timeout(PHONE_ANSWER_SECONDS):
                    await self._room.phone_answered()
            except TimeoutError:
                log_event("phone_rang_too_long", level=logging.WARNING, seconds=PHONE_ANSWER_SECONDS)
                return self._start_failure("phone_rang_too_long", "service_error", "failed")
            # Noted here: a person who hangs up at this very moment has answered all the same.
            self._answered_at_ms = round(self._clock() * 1000)
            return ReadyCall(grant, ready, caller, takeover=False)
        finally:
            for task in (joining, telling):
                task.cancel()
            await asyncio.gather(joining, telling, return_exceptions=True)

    async def _phone_joins(self) -> Caller:
        self._caller = await self._room.wait_for_phone()
        return self._caller

    def _phone_left(self, gone: Gone) -> Refusal:
        """The dialled phone left or the room ended before the talk began. The room is always ended, because
        a phone could still ring in it."""
        if self._answered_at_ms is not None:
            if gone == "lost":
                return Refusal("phone_left", "end_room", self._make_end("ended", "service", "service_error"))
            return Refusal("phone_left", "end_room", self._make_end("ended", "caller", "caller_hung_up"))
        why = self._room.why_left() if gone == "left" else None
        log_event("phone_left_early", level=logging.WARNING, status=(why or gone).lower())
        if gone == "left" and self._caller is None:
            return self._start_failure("phone_left", "not_dialled", "failed")
        outcome, reason, ended_by = unanswered(why, self._room.phone_states())
        return Refusal("phone_left", "end_room", self._make_end(outcome, ended_by, reason))

    async def _browser_joins(self) -> Caller:
        caller = await self._room.wait_for_caller("browser")
        self._caller = caller
        self._caller_seen.set()
        return caller

    def _granted(self, grant: Grant, active: bool) -> None:
        self._grant = grant
        self._queue = CallQueue(
            self._app, started_at_ms=grant.started_at_ms, next_seq=grant.next_seq, clock=self._clock
        )
        self._queue.start()
        # After a crash the app's answer alone is not enough: the first agent may have died before its
        # `answered`
        # event arrived. LiveKit's own status of the caller decides too.
        self._takeover = grant.reissued and (active or grant.answered_at_ms is not None)
        if self._takeover:
            self._ring_ends = self._joined_at + RING_LIMIT
            self._answered_at_ms = (
                grant.answered_at_ms if grant.answered_at_ms is not None else grant.started_at_ms
            )
            log_event("takeover")
            # At once: the first agent's own `answered` may never have arrived. The same key again does no
            # harm.
            self._send_answered()

    def _send_answered(self) -> None:
        if self._queue and self._answered_at_ms is not None and not self._answered_sent:
            self._answered_sent = True
            self._queue.answered(self._answered_at_ms)

    async def _session_steps(self, grant: Grant) -> CallSettings | Refusal:
        try:
            info = await self._app.session()
        except Refused as error:
            log_event("session_refused", level=logging.WARNING, status=error.code)
            if error.status == 409:
                return self._start_failure("session_refused", "session_refused", "not_answered")
            if error.code == "token_revoked":
                return Refusal("token_revoked", "leave")  # another agent has the call
            if error.status == 401:
                return Refusal(
                    "session_refused", "end_room"
                )  # the token is dead: the call may have been erased
            return self._start_failure("session_refused", "service_error", "failed")
        except NoReply as error:
            log_event("session_no_reply", level=logging.ERROR, status=error.code)
            return self._start_failure("session_no_reply", "service_error", "failed")
        try:
            settings = read_session(info, grant)
        except (SessionInvalid, ValueError) as error:
            code = error.code if isinstance(error, SessionInvalid) else "session_invalid"
            log_event("session_invalid", level=logging.ERROR, status=code)
            return self._start_failure("session_invalid", "service_error", "failed")
        self._settings = settings
        self._actions = {action.name for action in settings.actions}
        self._language = settings.language
        try:
            async with asyncio.timeout(ENGINE_SECONDS):
                await self._engine.prepare(settings)
        except Exception as error:
            code = error.code if isinstance(error, EngineNotReady) else "engine_not_ready"
            log_event(
                code,
                level=logging.ERROR,
                error=None if isinstance(error, EngineNotReady | TimeoutError) else error,
            )
            return self._start_failure("engine_not_ready", "provider_error", "failed")
        return settings

    async def _caller_leaves(self) -> Gone:
        await self._caller_seen.wait()
        return await self._room.caller_gone()

    async def _rings_too_long(self) -> None:
        if self._ring_ends is None:
            await asyncio.Event().wait()
        # The end can move once, when a takeover is found. So this looks again after every sleep.
        while self._ring_ends is not None and (left := self._ring_ends - self._clock()) > 0:  # noqa: ASYNC110
            await asyncio.sleep(left)

    # ---- every way a call can fail to start (3.5) ----

    def _start_failure(self, code: str, reason: str, ringing: Literal["not_answered", "failed"]) -> Refusal:
        if self._grant is None:
            return Refusal(code, "end_room")
        # After a takeover the caller was already talking, so it was a real call: `ended`, never `failed`.
        end = self._make_end("ended" if self._takeover else ringing, "service", reason)
        return Refusal(code, "end_room", end, say_sorry=self._takeover and self._settings is not None)

    def _caller_left(self) -> Refusal:
        log_event("caller_left_early")
        if self._grant is None:
            return Refusal("caller_left", "leave")
        phone = self._grant.channel != "web_test"
        if not self._takeover and phone and self._clock() - self._ring_from >= RINGING_TIMED_OUT:
            # LiveKit's ringing time ran out: the caller did not choose to leave.
            return Refusal("caller_left", "leave", self._make_end("not_answered", "service", "not_answered"))
        # The app ignores ended_by for not_answered and failed, so a caller who leaves is sent as `ended`.
        return Refusal("caller_left", "leave", self._make_end("ended", "caller", "caller_hung_up"))

    def _connection_lost(self) -> Refusal:
        """Our own fault, not a caller who hung up. Without a connection there is no "sorry" either."""
        log_event("connection_lost", level=logging.ERROR)
        return replace(self._start_failure("connection_lost", "service_error", "failed"), say_sorry=False)

    def _dead_refusal(self) -> Refusal:
        return Refusal(
            self._app.dead or "token_dead", "leave" if self._app.dead == "token_revoked" else "end_room"
        )

    async def _refuse(self, refusal: Refusal) -> None:
        self.end = None if self._app.dead else refusal.end
        if refusal.say_sorry and self._settings and not self._app.dead:
            await self._sorry_after_takeover(self._settings)
        if refusal.fallback:
            await self._play_fallback(refusal.fallback)
        await self._close_room(refusal.then, guarded=refusal.end is None)

    async def _sorry_after_takeover(self, settings: CallSettings) -> None:
        """The caller is on the line already. One sentence if speech works within 2 s, otherwise no words."""
        if not self._takeover:
            raise RuntimeError("only a takeover may speak without answer()")
        try:
            async with asyncio.timeout(SORRY_SECONDS):
                await self._engine.start(self._room, self)
                await self._engine.say(self._saved(settings, phrases.SORRY), interruptible=False)
        except Exception:  # noqa: S110 - no words then; the room is ended next
            pass

    # ---- a refused call with a fallback (ca3-b) ----

    async def _play_fallback(self, fallback: Fallback) -> None:
        """The message or the forward, for 43 s at most. Whatever happens in it, the room is ended next."""
        self._fallback_used = True
        if not self._room.is_connected():
            return
        ends_at = asyncio.get_running_loop().time() + FALLBACK_SECONDS
        steps = asyncio.create_task(self._fallback_steps(fallback, ends_at))
        gone = asyncio.create_task(self._room.caller_gone())
        try:
            await asyncio.wait({steps, gone}, timeout=FALLBACK_SECONDS, return_when=asyncio.FIRST_COMPLETED)
            if not steps.done():
                if gone.done():  # hung up, or was transferred before LiveKit's reply came
                    log_event("fallback_over", status="caller_gone")
                else:
                    log_event("fallback_cut", level=logging.WARNING, status="too_long")
            elif error := steps.exception():
                log_event("fallback_failed", level=logging.ERROR, error=error)
        finally:
            steps.cancel()
            gone.cancel()
            await asyncio.wait({steps, gone}, timeout=STOP_SECONDS)

    async def _fallback_steps(self, fallback: Fallback, ends_at: float) -> None:
        # Another agent has crashed and disappears soon, or plays this same fallback, or waits as we do.
        waited = self._room.other_agent_present()
        voice, known = pick_voice(fallback.voice, fallback.language)
        if not known:
            log_event("voice_unknown", level=logging.WARNING)
        first = FixedLine("fallback", fallback.text, fallback.language)
        number, last = fallback.transfer_to, None
        if number and fallback.failed_text:
            last = FixedLine("fallback_failed", fallback.failed_text, fallback.language)
            # An agent before this one may have tried a transfer, also when the caller is already active.
            before = waited or (self._caller is not None and already_active(self._caller.attributes))
            if before or not self._room.can_transfer():
                log_event("transfer_not_possible", level=logging.WARNING)
                first, last, number = last, None, None
        # Before the answer, so the caller never waits in silence, also not after a failed transfer.
        made = await asyncio.gather(*(self._make_line(line, voice.name) for line in (first, last) if line))
        length = made[0]
        if last and self._room.other_agent_present():
            # It came meanwhile and is silent while it sees this one: speak at once, but without a transfer.
            first, last, number, length = last, None, None, made[1]
        if waited and not await self._alone_in_time(ends_at, length or 0.0):
            return
        if length is None:
            return  # without a voice the call is not answered
        self._room.subscribe_caller()
        await self._engine.play_line(self._room, first)
        if number and last:
            # The message must fit in whole after the ringing: it ends with the emergency number.
            spare = (made[1] or 0.0) + LAST_WORD_SECONDS + TRANSFER_REPLY_SECONDS + LAST_MESSAGE_SPARE
            left = ends_at - asyncio.get_running_loop().time() - spare
            # An agent that came meanwhile is silent while it sees this one.
            alone = not self._room.other_agent_present()
            if alone and await self._transfer(number, min(TRANSFER_RING_SECONDS, left)):
                return
            if made[1] is None:
                return
            await self._engine.play_line(self._room, last)
        await asyncio.sleep(LAST_WORD_SECONDS)
        log_event("fallback_played")

    async def _alone_in_time(self, ends_at: float, length: float) -> bool:
        """Silent until no other agent is there; one that stays is waited for until the 43 s are over. False:
        the message would not fit in whole any more, and what it loses is the emergency number at its end."""
        log_event("other_agent_waited_for", level=logging.WARNING)
        loop = asyncio.get_running_loop()
        latest = min(
            loop.time() + OTHER_AGENT_SECONDS, ends_at - length - LAST_WORD_SECONDS - LAST_MESSAGE_SPARE
        )
        while self._room.other_agent_present():  # noqa: ASYNC110 - the room has no event for it
            await asyncio.sleep(0.5)
        if loop.time() <= latest:
            return True
        log_event("message_no_time", level=logging.WARNING)
        return False

    async def _make_line(self, line: FixedLine, voice_name: str) -> float | None:
        try:
            async with asyncio.timeout(FALLBACK_SOUND_SECONDS):
                return await self._engine.make_line(line, voice_name)
        except Exception as error:
            code = error.code if isinstance(error, EngineNotReady) else "engine_not_ready"
            log_event("line_failed", level=logging.ERROR, status=code)
            return None

    async def _transfer(self, number: str, ring_seconds: float) -> bool:
        """One try. False: the caller is still ours."""
        if ring_seconds < TRANSFER_RING_LEAST:
            log_event("transfer_no_time", level=logging.WARNING)
            return False
        try:
            async with asyncio.timeout(ring_seconds + TRANSFER_REPLY_SECONDS):
                await self._room.transfer_caller(number, ring_seconds)
        except Exception as error:
            log_event("transfer_failed", level=logging.WARNING, error=error)
            return False
        log_event("transferred")
        return True

    # ---- step 8: the answer ----

    async def answer(self, ready: ReadyCall) -> None:
        """The only place where an agent answers: it subscribes to the caller and lets the engine publish."""
        if not isinstance(ready, ReadyCall):
            raise TypeError("answer() needs a ReadyCall")
        settings = ready.settings
        if settings.recording_enabled:
            self._recorder = self._make_recorder(settings.recording_max_bytes)
        self._room.sound = self._recorder or _NoSound()
        if settings.opt_out:
            self._room.on_key = self.key
        self._room.subscribe_caller()
        # At the same moment, before any word: the `answered` event, the time limit, the recording clock, the
        # heartbeat.
        if self._answered_at_ms is None:
            self._answered_at_ms = round(self._clock() * 1000)
        self._send_answered()
        self._silence = SilenceRule(settings.silence_seconds)
        if self._recorder:
            self._recorder.start(self._answered_at_ms / 1000)  # time zero of the file is the answer
        log_event("answered")
        # Before the engine starts, so a hang-up and the time limit count even when it never does.
        self._spawn(self._caller_hangs_up())
        # Counted from the answer, or from the first answer after a takeover.
        self._limit = TimeLimit(self._answered_at_ms / 1000, ready.grant.max_call_seconds, self._clock)
        self._spawn(self._run_limit(self._limit))
        async with asyncio.timeout(START_SECONDS):
            await self._engine.start(self._room, self)

    # ---- steps 9 to 11 ----

    async def _converse(self, ready: ReadyCall) -> None:
        self._spawn(self._begin(ready))
        await self._decided.wait()
        decision = self._decision or _Decision("service_error", "service")
        await self._stop_tasks()
        if decision.spoke:
            await asyncio.sleep(LAST_WORD_SECONDS)
        if decision.finish and not self._app.dead:
            self.end = self._make_end("ended", decision.ended_by, decision.reason)
        log_event("call_over", status=decision.reason)
        await self._close_room(decision.then, guarded=False)

    async def _begin(self, ready: ReadyCall) -> None:
        try:
            await self.answer(ready)
        except Exception as error:
            log_event("answer_failed", level=logging.ERROR, error=error)
            self._decide("provider_error", "service")
            return
        self._spawn(self._talk(ready))
        if ready.settings.outbound and self._detect_machines:
            self._spawn(self._look_for_a_machine())
        if self._log_sip_headers and ready.settings.channel == "pstn":
            self._spawn(self._log_headers())

    async def _look_for_a_machine(self) -> None:
        """An answering machine: hang up at once, without a message. The talk never waits for this, and only a
        sure answer in time ends the call: a failing or slow detector means a person. So do two
        turns, a wish for no more calls or an `end_call`: after `voicemail` the app phones again."""
        try:
            async with asyncio.timeout(MACHINE_SECONDS + 2):
                machine = await self._engine.detect_machine()
        except Exception as error:
            log_event("machine_detection_failed", level=logging.WARNING, error=error)
            return
        if not machine:
            return
        talks = self._queue is not None and self._queue.totals.caller_turns >= 2
        if self._wish or self._end_asked or talks:
            log_event("machine_ignored")
            return
        self._decide("voicemail", "agent")

    async def _stop_tasks(self) -> None:
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _spawn(self, work: Coroutine[Any, Any, None]) -> asyncio.Task[None]:
        task = asyncio.create_task(work)
        self._tasks.add(task)

        def done(finished: asyncio.Task[None]) -> None:
            self._tasks.discard(finished)
            if not finished.cancelled() and (error := finished.exception()):
                log_event("call_part_failed", level=logging.ERROR, error=error)
                self._decide("service_error", "service")

        task.add_done_callback(done)
        return task

    def _decide(
        self,
        reason: str,
        ended_by: Literal["caller", "agent", "limit", "service"],
        *,
        then: Literal["end_room", "leave"] = "end_room",
        finish: bool = True,
        spoke: bool = False,
    ) -> None:
        """The first reason wins."""
        if self._decision is None:
            self._decision = _Decision(reason, ended_by, then, finish, spoke)
            self._decided.set()

    async def _caller_hangs_up(self) -> None:
        if await self._room.caller_gone() == "lost":
            log_event("connection_lost", level=logging.ERROR)
            self._decide("service_error", "service")
        else:
            self._decide("caller_hung_up", "caller")

    async def _run_limit(self, limit: TimeLimit) -> None:
        """Does not depend on the engine: a stuck engine cannot make a call longer."""
        await limit.wait(WRAP_UP_BEFORE)
        try:
            self._engine.wrap_up()
        except Exception as error:
            log_event("wrap_up_failed", level=logging.WARNING, error=error)
        await limit.wait(GOODBYE_BEFORE)
        goodbye = asyncio.create_task(self._say(self._line(phrases.GOODBYE_LIMIT), interruptible=False))
        try:
            await limit.wait()
        finally:
            goodbye.cancel()
        self._decide("max_length", "limit")

    async def _talk(self, ready: ReadyCall) -> None:
        settings = ready.settings
        silence = self._silence
        if silence is None:
            raise RuntimeError("the call was not answered")
        dropped = self._line(phrases.LINE_DROPPED) if ready.takeover else None
        # Under the same lock as every other line: a goodbye that cannot wait must not cut the notice.
        async with self._speaking:
            if self._limit and self._limit.seconds_left() <= GOODBYE_BEFORE:
                return  # a takeover just before the limit: only the goodbye is said, and the limit ends it
            played = await play_opener(
                self._engine, settings.opener, notice_done=self._notice_done, after_notice=dropped
            )
        if not played:
            # Without a finished notice nothing of the caller is kept, and the call does not go on.
            log_event("notice_not_finished", level=logging.WARNING)
            if self._recorder:
                self._recorder.discard()
            await asyncio.sleep(
                LAST_WORD_SECONDS
            )  # a caller who hung up is the reason more often than a broken line
            self._decide("provider_error", "service")
            return
        # The silence rule starts when the greeting ends.
        while True:
            if await silence.next() == "goodbye":
                await self._say(self._line(phrases.GOODBYE_SILENCE), interruptible=False)
                self._decide("silence", "agent", spoke=True)
                return
            await self._say(self._line(phrases.STILL_THERE), interruptible=True)

    def _notice_done(self) -> None:
        self._notice_ended_at = self._clock()
        if self._recorder:
            self._recorder.notice_done(self._notice_ended_at)

    async def _log_headers(self) -> None:
        try:
            async with asyncio.timeout(5.0):
                log_header_names(await self._room.sip_header_names())
        except Exception as error:
            log_event(
                "sip_header_names_failed",
                level=logging.WARNING,
                error=None if isinstance(error, TimeoutError) else error,
            )

    async def _say(
        self, line: FixedLine, *, interruptible: bool, begun: Callable[[], None] | None = None
    ) -> bool:
        async with self._speaking:
            if self._silence:
                self._silence.busy("line", True)
            try:
                return await self._engine.say(line, interruptible, begun)
            except Exception as error:
                log_event("say_failed", level=logging.WARNING, error=error)
                return False
            finally:
                if self._silence:
                    self._silence.busy("line", False)

    def _line(self, key: str) -> FixedLine:
        """A fixed sentence in the current language, in the form that fits the voice."""
        settings = self._settings
        if settings is None:
            raise RuntimeError("no fixed line before the session")
        own = self._language == settings.language
        voice, _ = pick_voice(settings.voice_name if own else None, self._language)
        return phrases.phrase(key, self._language, voice.gender, settings.outbound)

    @staticmethod
    def _saved(settings: CallSettings, key: str) -> FixedLine:
        """A sentence that was turned into sound early, so it plays even when speech is down."""
        return next(line for line in settings.saved if line.key == key)

    # ---- EngineEvents ----

    def turn(self, turn: Turn) -> None:
        if self._queue is None or self._settings is None:
            return
        if turn.speaker == "caller":
            self._hearing_breaks = 0
            if self._silence:
                self._silence.caller_spoke()
            # One rule for sound and words: nothing the caller says before the notice has finished is kept. A
            # turn
            # that starts before that moment is left out whole, and gets no number.
            if self._notice_ended_at is None or turn.started_at < self._notice_ended_at:
                return
        elif not turn.fixed:
            self._model_failures = 0
            if turn.language in self._settings.allowed_languages:
                self._language = turn.language
        added = self._queue.add_turn(
            turn.speaker,
            turn.text,
            started_at_ms=round(turn.started_at * 1000),
            ended_at_ms=round(turn.ended_at * 1000),
            language=turn.language,
            interrupted=turn.interrupted,
        )
        if added and turn.speaker == "caller":
            self._end_rule.caller_turn_stored()
            # Speech that began just before end_call is reported only as this turn. The turn that end_call
            # answers does no harm: LiveKit reports it before the reply uses its tools.
            self._end_rule.caller_speaks()
            self._caller_starts += 1

    def activity(self, who: Speaker, speaking: bool) -> None:
        if who == "caller":
            self._caller_speaking = speaking
        if self._silence:
            self._silence.busy(who, speaking)
        if who == "caller" and speaking:
            if self._silence:
                self._silence.caller_spoke()
            self._end_rule.caller_speaks()
            self._caller_starts += 1

    def replying(self, busy: bool) -> None:
        if self._silence:
            self._silence.busy("reply", busy)

    def usage(self, totals: Usage) -> None:
        if self._queue is None:
            return
        self._queue.set_totals(
            first_reply_ms=totals.reply_ms[0] if totals.reply_ms else None,
            reply_p50_ms=percentile(totals.reply_ms, 0.5),
            reply_p95_ms=percentile(totals.reply_ms, 0.95),
            stop_p90_ms=percentile(totals.stop_ms, 0.9),
            stt_seconds=None if totals.stt_seconds is None else round(totals.stt_seconds),
            tts_characters=totals.tts_characters,
            llm_input_tokens=totals.llm_input_tokens,
            llm_output_tokens=totals.llm_output_tokens,
        )

    def end_requested(self) -> None:
        self._end_asked = True
        if self._decision is None and self._settings:
            self._spawn(self._end_call())

    async def _end_call(self) -> None:
        # The model decides that the call ends; code speaks the words, and the caller's next words cancel it.
        if self._answering_wish:
            return  # both tools in one reply: the caller hears the answer to the wish, and the call goes on
        # Nothing waits between the last look at the actions and run(): one that starts later stops the end.
        if not await self._nothing_open():
            return
        if self._limit and self._limit.seconds_left() <= GOODBYE_BEFORE:
            return  # the goodbye of the time limit is said now, and the limit ends the call
        if await self._end_rule.run(lambda: self._say(self._line(phrases.GOODBYE), interruptible=True)):
            self._decide("agent_ended", "agent", spoke=True)

    async def _nothing_open(self) -> bool:
        """The caller hears the result of a running action before the goodbye. False: the call goes on,
        because the caller spoke, an action was not done, or it took too long. Silence or the time limit
        ends such a call."""
        starts = self._caller_starts
        try:
            async with asyncio.timeout(GOODBYE_WAIT_SECONDS):
                while True:
                    if not await self._engine.told():
                        return False
                    running = [task for (name, _), task in self._acting.items() if name not in UNSPOKEN]
                    if not running:
                        return self._caller_starts == starts and not self._caller_speaking
                    await asyncio.wait(running)
                    if any(task.cancelled() or not task.result().done for task in running):
                        return False
        except TimeoutError:
            log_event("goodbye_dropped", level=logging.WARNING, seconds=GOODBYE_WAIT_SECONDS)
            return False

    def problem(self, part: Part, final: bool) -> None:
        if self._queue is None or self._settings is None:
            return
        if not final:
            self._queue.add_event("ai_retry", code=part)
            if part != "stt":
                return
            self._caller_speaking = False
            if self._silence:
                self._silence.busy("caller", False)  # the end of the caller's speech may never be reported
            if not self._hearing_is_lost():
                return
        log_event("provider_failed", level=logging.ERROR, status=part)
        if self._decision is None:
            self._spawn(self._after_failure(part, self._settings, self._queue))

    def _hearing_is_lost(self) -> bool:
        """Counts a break. True once, when it has to end the call.

        LiveKit tries again every half second, or 5 s when nothing answers. So while the hearing stays away,
        a later break always comes, and one of them ends the call.
        """
        at = asyncio.get_running_loop().time()
        if self._hearing_breaks == 0:
            self._hearing_broke_at = at
        self._hearing_breaks += 1
        away = at - self._hearing_broke_at
        if self._hearing_lost or self._hearing_breaks < FAILURES_IN_A_ROW or away < HEARING_AWAY_SECONDS:
            return False
        self._hearing_lost = True
        return True

    async def _after_failure(self, part: Part, settings: CallSettings, queue: CallQueue) -> None:
        queue.add_event("backup_used", code=part)
        if part == "llm":
            self._model_failures += 1
            if self._model_failures < FAILURES_IN_A_ROW:
                await self._say(self._saved(settings, phrases.SORRY), interruptible=True)
                return
        await self._say(self._saved(settings, phrases.GOODBYE), interruptible=False)
        self._decide("provider_error", "service", spoke=True)

    async def look_up(self, question: str) -> tuple[str, ...]:
        """One look-up at a time and at most 10 a minute. (): nothing is known now, never "there is none"."""
        now = asyncio.get_running_loop().time()
        while self._look_ups and now - self._look_ups[0] >= 60:
            self._look_ups.popleft()
        if self._looking or len(self._look_ups) >= LOOK_UPS_A_MINUTE or self._grant is None:
            return ()
        self._looking = True
        self._look_ups.append(now)
        try:
            return tuple(await self._app.knowledge(question))
        finally:
            self._looking = False

    # ---- no more calls, please (ca3-d) ----

    def stop_calls(self, way: Literal["voice", "key"] = "voice") -> None:
        """The event waits in the queue at once, so an end of the call or a slow app cannot lose the wish.
        A second wish gets the sentence again, but no second event."""
        if self._queue is None or self._settings is None:
            return
        if self._wish is None:
            self._wish = self._queue.add_event(OPT_OUT, way)
        if self._decision or self._answering_wish:
            return  # the call is over, or the answer is on its way
        self._drop_question()
        self._stay_on_the_line()
        self._answering_wish = True
        self._spawn(self._answer_wish(self._settings, self._queue, self._wish))

    def key(self, digit: str) -> None:
        """Two single presses of key 9 are the wish too: the first brings a question, the second confirms it.
        A 9 with another key close to it is part of a number that somebody types, and never counts. Only the
        time of a key is kept, and no key is logged: people type card numbers and codes."""
        loop = asyncio.get_running_loop()
        alone = loop.time() - self._key_at >= KEY_ALONE_SECONDS
        self._key_at = loop.time()
        if self._lone_key:
            self._lone_key.cancel()
            self._lone_key = None
        if digit != STOP_KEY:
            self._drop_question()
            return
        # As with words, nothing counts before the notice has finished.
        if not alone or self._notice_ended_at is None or self._wish_is_settled():
            return
        self._stay_on_the_line()
        self._confirms = loop.time() < self._key_until
        self._lone_key = loop.call_later(KEY_ALONE_SECONDS, self._key_stood_alone)

    def _key_stood_alone(self) -> None:
        self._lone_key = None
        if self._wish_is_settled():
            return
        if self._confirms:
            self.stop_calls("key")
        elif self._decision is None and (self._question is None or self._question.done()):
            self._stay_on_the_line()
            self._question = self._spawn(self._ask_for_the_key_again())

    def _wish_is_settled(self) -> bool:
        took = self._queue is not None and self._wish is not None and self._queue.took(self._wish)
        return took or self._answering_wish

    async def _ask_for_the_key_again(self) -> None:
        question = asyncio.current_task()

        def begun() -> None:
            # LiveKit may still report the first sound just after the question was dropped.
            if question is self._question and question and not question.done():
                self._key_until = math.inf

        await self._say_before_goodbye(phrases.PRESS_AGAIN, begun)
        if self._key_until:
            self._key_until = asyncio.get_running_loop().time() + KEY_AGAIN_SECONDS

    def _drop_question(self) -> None:
        self._key_until = 0.0
        if self._question:
            self._question.cancel()
            self._question = None

    def _stay_on_the_line(self) -> None:
        """The caller did something, as if they had spoken: the silence rule counts anew, and a goodbye that
        waits or is just being said does not end the call now."""
        if self._silence:
            self._silence.caller_spoke()
        self._end_rule.caller_speaks()
        self._caller_starts += 1

    async def _answer_wish(self, settings: CallSettings, queue: CallQueue, wish: str) -> None:
        if self._silence:
            self._silence.busy("wish", True)
        try:
            key = phrases.NUMBER_HIDDEN
            if settings.opt_out != "hidden":
                await queue.flush(WISH_SECONDS)
                # Only what is true: the list is named only when the app has the wish.
                key = phrases.ON_THE_LIST if queue.took(wish) else phrases.WISH_NOTED
            await self._say_before_goodbye(key)
        finally:
            self._answering_wish = False
            if self._silence:
                self._silence.busy("wish", False)

    async def _say_before_goodbye(self, key: str, begun: Callable[[], None] | None = None) -> None:
        """Gives way to the goodbye of the time limit, also while it waits for another line."""
        left = self._limit.seconds_left() - GOODBYE_BEFORE if self._limit else None
        if left is not None and left <= 0:
            return
        with contextlib.suppress(TimeoutError):
            async with asyncio.timeout(left):
                await self._say(self._line(key), interruptible=True, begun=begun)

    # ---- actions during the call (ca2-b) ----

    def act(self, name: str, values: Mapping[str, Any]) -> asyncio.Task[Acted] | Acted:
        """Starts an action the model asked for, once. The task is not one of the call's own, so neither an
        interruption nor the end of the call stops it: save() waits for it."""
        if name not in self._actions or self._decision:
            return Acted(prompt.action_note(name, "not_done", "not_available"))
        key = (name, json.dumps(values, sort_keys=True))
        if key in self._acting:
            return Acted(prompt.not_started(name, prompt.SAME_RUNNING), done=True)
        if name not in READS:
            # An internal change and one for the caller never wait for each other.
            internal = name in UNSPOKEN
            if any(other not in READS and (other in UNSPOKEN) == internal for other, _ in self._acting):
                return Acted(prompt.not_started(name, prompt.OTHER_RUNNING))
            last = self._last_change.get(internal)
            if last and last[0] == key:
                # An interrupted model asks for the same thing twice.
                return Acted(prompt.DONE_BEFORE + last[1].text, done=True)
        task = self._acting[key] = asyncio.create_task(self._act(key, name, values))
        if name not in UNSPOKEN:
            self._end_rule.caller_speaks()  # a goodbye that is just being said does not end the call now
            if self._silence:
                self._silence.busy("action", True)
        task.add_done_callback(lambda _: self._action_over(key))
        return task

    def _action_over(self, key: tuple[str, str]) -> None:
        self._acting.pop(key, None)
        if self._silence and all(name in UNSPOKEN for name, _ in self._acting):
            self._silence.busy("action", False)

    async def _act(self, key: tuple[str, str], name: str, values: Mapping[str, Any]) -> Acted:
        step = signing.new_nonce()  # one wish, one step: every retry of act() carries it
        try:
            if self._queue and not self._answered_known:
                self._answered_known = await self._queue.flush(ANSWERED_SECONDS)
            reply = await self._app.act(name, step, values, self._post_answered)
        except Exception as error:
            log_event("action_failed", level=logging.ERROR, error=error)
            reply = ActionReply("uncertain", "service_error")
        # Only fixed words: never the input, the result or what was asked for.
        level = logging.WARNING if reply.error else logging.INFO
        log_event("action_over", level=level, status=reply.error or reply.state)
        gone: set[str] = set()
        if reply.error in NO_ACTIONS:
            gone = set(self._actions)
        elif reply.error in NO_SUCH_ACTION or (reply.state == "uncertain" and name not in READS):
            gone = {name}  # a change that may have been done is never tried again, also not as a new wish
        elif reply.state == "refused" and reply.code == "earlier_unclear":
            gone = {name}  # an earlier message may have arrived: no other one in this call
        if gone:
            self._actions -= gone
            self._engine.remove_actions(gone)
        wrong = reply.state == "not_done" and reply.error in ("invalid", "too_large")
        acted = Acted(
            prompt.action_note(
                name,
                "invalid" if wrong else reply.state,
                reply.code,
                reply.data,
                reply.id,
                outbound=self._outbound,
            ),
            self._tools_after(name, reply, wrong),
            done=reply.state in ("done", "simulated"),
        )
        if name not in READS and acted.done:
            self._last_change[name in UNSPOKEN] = (key, acted)
        return acted

    def _tools_after(self, name: str, reply: ActionReply, wrong: bool) -> tuple[str, ...]:
        """What the model may do before the caller speaks again: look for other times, or once correct its
        input. Never more, so it cannot go in circles or change something without a yes."""
        if name in UNSPOKEN:
            return ()  # no reply follows it
        again, self._input_was_wrong = wrong and not self._input_was_wrong, wrong
        if again:
            return (name,)
        not_free = reply.state == "refused" and reply.code in ("slot_unavailable", "day_not_allowed")
        return ("list_slots",) if not_free and "list_slots" in self._actions else ()

    async def _post_answered(self) -> None:
        """The app does not know yet that the call was answered. The same key again does no harm."""
        if self._queue and self._answered_at_ms is not None:
            self._queue.answered(self._answered_at_ms)
            await self._queue.flush(ANSWERED_SECONDS)

    async def _last_actions(self) -> None:
        """Before `finish`, because the app takes no action after it. A look-up helps nobody any more."""
        for (name, _), task in self._acting.items():
            if name in READS:
                task.cancel()
        if self._acting:
            await asyncio.wait(list(self._acting.values()), timeout=LAST_ACTION_SECONDS)

    # ---- the app says the token is dead (4.2) ----

    def _token_dead(self, code: str) -> None:
        if self._queue:
            self._queue.drop()
        if self._recorder:
            self._recorder.discard()
        if code == "token_revoked":
            # Another agent has the call. Stop speaking and leave; deleting the room would cut the caller off.
            self._decide(code, "service", then="leave", finish=False)
        elif code != "token_expired":
            # The call was erased: drop everything and hang up.
            self._decide(code, "service", finish=False)

    # ---- the end ----

    def _make_end(
        self,
        outcome: Literal["ended", "not_answered", "failed"],
        ended_by: Literal["caller", "agent", "limit", "service"],
        reason: str,
    ) -> CallEnd:
        now_ms = round(self._clock() * 1000)
        answered = self._answered_at_ms if outcome == "ended" else None
        duration = (
            None if answered is None else min(max(0, round((now_ms - answered) / 1000)), MAX_DURATION_SECONDS)
        )
        return CallEnd(outcome, ended_by, reason, now_ms, self._engine.name, answered, duration)

    async def _close_room(self, then: Literal["end_room", "leave"], *, guarded: bool) -> None:
        if self._room_closed:
            return
        self._room_closed = True
        try:
            async with asyncio.timeout(STOP_SECONDS):
                await self._engine.stop()
        except Exception as error:
            log_event(
                "engine_stop_failed",
                level=logging.WARNING,
                error=None if isinstance(error, TimeoutError) else error,
            )
        # With our own connection lost, or another agent in the room, the call may belong to a new agent.
        # Without a token: only leave. With one, the app is asked first, by a post that does no harm.
        # Not after a fallback: the app gives one only to a call that is never granted. Another one
        # has then crashed or has only the same words to play, and leaving could mean endless silence.
        doubt = not self._fallback_used and (
            not self._room.is_connected() or self._room.other_agent_present()
        )
        if then == "end_room" and doubt:
            if guarded or self._queue is None:
                then = "leave"
            else:
                await self._queue.send_totals(ASK_SECONDS)
        # Whatever the reason of the end was: another agent talks to this caller now.
        if self._app.dead == "token_revoked":
            then = "leave"
        if then == "leave":
            self._room.shutdown()
        elif not await end_room(self._room):
            self._hangup = asyncio.create_task(keep_hanging_up(self._room))

    async def save(self) -> None:
        """Everything after the call: finish, missing turns, the recording, finish again. Never raises."""
        loop = asyncio.get_running_loop()
        began = loop.time()
        try:
            if self._lone_key:  # the caller hung up just after the 9, so no other key follows it
                self._lone_key.cancel()
                self._key_stood_alone()
            await self._last_actions()
            if self._outbound and self._hangup:
                # After `finish` the app may phone again, and in this room a phone could still ring.
                await asyncio.wait({self._hangup}, timeout=ROOM_END_SECONDS)
            recording = None
            keep = self.end is not None and self._queue is not None and not self._app.dead
            if self._recorder:
                if keep and self.end and self.end.answered_at_ms is not None:
                    recording = await self._recorder.close()
                else:
                    self._recorder.discard()
            if keep and self.end and self._queue:
                await save_call(
                    self._app,
                    self._queue,
                    self.end,
                    recording,
                    seconds=SAVE_SECONDS - (loop.time() - began),
                    put=self._put,
                    clock=self._clock,
                )
            elif self._queue:
                await self._queue.close()
        except Exception as error:
            log_event("saving_failed", level=logging.ERROR, error=error)
        finally:
            if self._hangup:
                self._hangup.cancel()
            await self._app.aclose()
