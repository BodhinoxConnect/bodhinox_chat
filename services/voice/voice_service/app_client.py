"""Talks to the app: the nine routes of voice-internal/v1 (docs/voice-internal/voice-internal-v1.md).

Nothing here puts a token, a body or an address into an error or a log line. An AppError holds a code and a
status.
"""

import asyncio
import contextlib
import json
import logging
import re
import time
import unicodedata
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import date
from typing import Any, Protocol

import aiohttp

from . import signing
from .engine.base import LANGUAGES, Action, EarlierCall, Goal, Language, OptOut, Word
from .limits import READY_SECONDS
from .quiet_logs import log_event
from .version import VERSION

RETRY_DELAYS = (1.0, 2.0, 4.0, 8.0, 15.0)  # the last one repeats
TOKEN_CODES = ("token_invalid", "token_revoked", "token_expired")
_MAX_QUERY = 500
READY_TRY_SECONDS = 4.0
ACTION_TRY_SECONDS = 15.0
ACTION_SECONDS = 30.0  # then nobody knows whether it was done
ACTION_DELAYS = (2.0, 4.0, 8.0)  # the last one repeats
_ACTION_STATES = ("done", "refused", "uncertain", "simulated")
_UUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_ACTION_NAME = re.compile(r"[a-z][a-z0-9_]{0,59}")  # it becomes a part of the path
_OWN_TOOLS = ("look_up", "end_call")
# The sizes of the contract. What is longer is cut, so that a wrong reply cannot fill the prompt.
_MAX_EARLIER, _MAX_SUMMARY = 2, 500
_MAX_GOALS, _MAX_LABEL, _MAX_CHOICES, _MAX_CHOICE = 20, 60, 50, 100
_MAX_GOAL_BYTES = 8192  # all goals together
_MAX_WORDS, _MAX_WORD, _MAX_SAY = 30, 40, 60
_MAX_FALLBACK = 400
_MOBILE = re.compile(r"91[6-9][0-9]{9}")  # Indian, without a plus
_NO_FALLBACK = ("line_unknown", "call_closed", "stale_attempt")  # the contract: never one after these


class AppError(Exception):
    """`code` is the app's code, or no_reply, bad_reply or http_<status>."""

    def __init__(self, code: str, status: int | None = None, retry_after: float = 0.0) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.retry_after = retry_after


class NoReply(AppError):
    """Nothing usable came back: no connection, too slow, 408, 429, 5xx or an unreadable reply. May be
    tried again."""


@dataclass(frozen=True)
class Fallback:
    """What the caller gets when no agent may answer (ca3-b): a message, or with `transfer_to` a forward."""

    language: Language
    voice: str | None
    text: str = field(repr=False)
    transfer_to: str | None = field(default=None, repr=False)
    failed_text: str | None = field(default=None, repr=False)  # always there with `transfer_to`


class Refused(AppError):
    """The app said no. Never send the same again."""

    fallback: Fallback | None = None  # only on a 409 of `inbound`, and only a usable one


@dataclass(frozen=True)
class Reply:
    status: int
    body: bytes
    retry_after: str | None = None


class Transport(Protocol):
    async def __call__(self, path: str, headers: Mapping[str, str], body: bytes) -> Reply: ...


@dataclass(frozen=True)
class Grant:
    """The app's yes. Without one the service does not answer."""

    token: str = field(repr=False)
    expires_at_ms: int
    started_at_ms: int  # time zero of the turns
    max_call_seconds: int
    channel: str  # "pstn" or "web_test"
    direction: str
    purpose: str
    reissued: bool = False  # a new agent after a crash
    answered_at_ms: int | None = None
    next_seq: int = 0
    call_id: str | None = None  # the app's own id of the call, for log lines only


@dataclass(frozen=True)
class SessionInfo:
    """What `session` said. Only the types are checked here; the rules of design 3.4 belong to the caller."""

    agent_name: str
    instructions: str = field(repr=False)
    greeting: str | None = field(repr=False)
    language: str
    switch_languages: tuple[str, ...]
    voice_name: str | None
    speed: float
    formality: str
    chat_model: str
    ai_text: str = field(repr=False)
    recording_text: str = field(repr=False)
    recording_enabled: bool
    recording_max_bytes: int
    max_call_seconds: int
    silence_seconds: float
    knowledge_pack: tuple[str, ...] = field(repr=False)
    knowledge_cut: bool
    actions: tuple[Action, ...] = ()
    today: date | None = None
    goals: tuple[Goal, ...] = ()
    earlier_calls: tuple[EarlierCall, ...] = field(default=(), repr=False)
    words: tuple[Word, ...] = field(default=(), repr=False)
    opt_out: OptOut | None = None


@dataclass(frozen=True)
class ActionReply:
    """How an action ended. `error`: the app's code when it said no to the request itself, else None."""

    state: str  # one of _ACTION_STATES, or not_done: it was certainly not done
    code: str
    data: dict[str, Any] | None = field(default=None, repr=False)
    error: str | None = None
    id: str | None = field(default=None, repr=False)  # the booking, task or deal


@dataclass(frozen=True)
class FinishResult:
    status: str
    missing_turns: tuple[tuple[int, int], ...]  # both ends included
    recording: str


def encode(payload: object) -> bytes:
    """Real letters, not \\u escapes: a Telugu letter is three bytes and not six."""
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def _http_transport(base_url: str, session: aiohttp.ClientSession) -> Transport:
    async def send(path: str, headers: Mapping[str, str], body: bytes) -> Reply:
        # No redirect: the token must not follow one to another host.
        async with session.post(base_url + path, data=body, headers=headers, allow_redirects=False) as reply:
            return Reply(reply.status, await reply.read(), reply.headers.get("Retry-After"))

    return send


def _retry_after(text: str | None) -> float:
    return float(text) if text and re.fullmatch(r"\d{1,5}", text.strip()) else 0.0


class AppClient:
    """One call's line to the app. inbound() or claim() stores the token, which every later post carries."""

    def __init__(
        self,
        base_url: str,
        secret: str,
        *,
        transport: Transport | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._base_url = base_url
        self._secret = secret
        self._transport = transport
        self._clock = clock
        self._session: aiohttp.ClientSession | None = None
        self._token: str | None = None
        self.dead: str | None = None  # the token code that ended this client
        # Called once, with token_invalid, token_revoked or token_expired. What to do then: design 4.2.
        self.on_dead: Callable[[str], None] | None = None

    async def aclose(self) -> None:
        if self._session:
            await self._session.close()
            self._session = None

    # ---- one try ----

    async def post(self, route: str, body: bytes, limit: float = 10.0) -> dict[str, Any]:
        """One signed try. Raises NoReply or Refused."""
        if self.dead:
            raise Refused(self.dead, 401)
        token = None if route in ("claim", "inbound") else self._token
        if token is None and route not in ("claim", "inbound"):
            raise Refused("no_token")
        path = signing.path_of(route)
        headers = {
            "Content-Type": "application/json",
            signing.SIGNATURE_HEADER: signing.sign(
                secret=self._secret,
                t=int(self._clock()),
                nonce=signing.new_nonce(),
                path=path,
                body=body,
                token=token,
            ),
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            async with asyncio.timeout(limit):
                reply = await self._send(path, headers, body)
        except (TimeoutError, aiohttp.ClientError, OSError):
            # "from None": the error of the library can hold the address.
            raise NoReply("no_reply") from None
        return self._read(reply, route, had_token=token is not None)

    async def _send(self, path: str, headers: Mapping[str, str], body: bytes) -> Reply:
        if self._transport is None:
            self._session = aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar())
            self._transport = _http_transport(self._base_url, self._session)
        return await self._transport(path, headers, body)

    def _read(self, reply: Reply, route: str, *, had_token: bool) -> dict[str, Any]:
        try:
            data = json.loads(reply.body)
        except ValueError:
            data = None
        if reply.status == 200:
            if isinstance(data, dict):
                return data
            raise NoReply("bad_reply", 200)
        code = data.get("error") if isinstance(data, dict) else None
        if not isinstance(code, str) or not re.fullmatch(r"[a-z0-9_]{1,60}", code):
            code = f"http_{reply.status}"
        if reply.status in (408, 429) or reply.status >= 500:
            raise NoReply(code, reply.status, _retry_after(reply.retry_after))
        if code == "stale":
            log_event("clock_wrong", level=logging.ERROR)
        if had_token and reply.status == 401 and code in TOKEN_CODES and not self.dead:
            self.dead = code
            if self.on_dead:
                self.on_dead(code)
        refused = Refused(code, reply.status)
        if route == "inbound" and reply.status == 409 and code not in _NO_FALLBACK and isinstance(data, dict):
            refused.fallback = _fallback(data)
        raise refused

    # ---- more tries ----

    async def post_until(
        self, deadline: float, route: str, payload: object, limit: float = 10.0
    ) -> dict[str, Any]:
        """Tries again after 1, 2, 4, 8 and then every 15 s, until `deadline` (loop time). Raises the last
        error."""
        body = encode(payload)
        return await until(deadline, lambda left: self.post(route, body, min(limit, left)))

    # ---- before the answer ----

    async def inbound(self, sip: Mapping[str, str | None], instance_id: str) -> Grant:
        """Asks for a phone call: 3 tries of 2.5 s, 8 s in all. `sip` holds the five fields taken from the
        SIP attributes.

        A try that is too slow is closed before the next one starts, so an old reply can never be used.
        """
        attempt = 0

        def body() -> bytes:
            nonlocal attempt
            attempt += 1
            return encode(
                {**sip, "agent_instance_id": instance_id, "attempt": attempt, "service_version": VERSION}
            )

        return self._granted(await self._quick("inbound", body, seconds=8.0, each=2.5, tries=3, apart=2.0))

    async def claim(self, claim: str) -> Grant:
        """Swaps the code of a browser test. It works once, so without a reply there is no second try."""
        body = encode({"claim": claim, "service_version": VERSION})
        return self._granted(
            await self._quick(
                "claim", lambda: body, seconds=8.0, each=8.0, tries=5, apart=1.5, after_silence=False
            )
        )

    async def session(self) -> SessionInfo:
        """The settings of the call, for up to 5 s."""
        data = await self._quick("session", lambda: b"{}", seconds=5.0, each=2.5, tries=5, apart=1.0)
        try:
            return _session_info(data)
        except (KeyError, TypeError, ValueError):
            raise NoReply("bad_reply", 200) from None

    async def _quick(
        self,
        route: str,
        body: Callable[[], bytes],
        *,
        seconds: float,
        each: float,
        tries: int,
        apart: float,
        after_silence: bool = True,
    ) -> dict[str, Any]:
        """The app limits the tries, so they start `apart` seconds from each other: a short restart of the app
        is outlasted. After a slow try the next one starts almost at once."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + seconds
        while True:
            tries -= 1
            began = loop.time()
            try:
                return await self.post(route, body(), min(each, deadline - loop.time()))
            except NoReply as error:
                received = error.status is not None and error.status != 200 and error.status != 408
                wait = max(0.25, error.retry_after, began + apart - loop.time())
                if not tries or not (received or after_silence) or loop.time() + wait >= deadline:
                    raise
            await asyncio.sleep(wait)

    def _granted(self, data: dict[str, Any]) -> Grant:
        try:
            grant = _grant(data)
        except (KeyError, TypeError, ValueError):
            raise NoReply("bad_reply", 200) from None
        self._token = grant.token
        return grant

    async def ready(self, at_ms: int) -> bool:
        """Says that the agent is ready, so that the app dials (ca3-c): for up to 10 s, with one key.

        False: end the call now, the app said no at once or the token is dead. True also without a reply:
        a try may have arrived, so the phone can still come.
        """
        event = {"key": "ready", "kind": "ready", "code": None, "value_ms": None, "at_ms": at_ms}
        body = encode({"turns": [], "events": [event]})
        tries = 0

        async def one_try(left: float) -> dict[str, Any]:
            nonlocal tries
            tries += 1
            return await self.post("turns", body, min(READY_TRY_SECONDS, left))

        try:
            await until(asyncio.get_running_loop().time() + READY_SECONDS, one_try)
        except AppError as error:
            log_event("ready_failed", level=logging.ERROR, status=error.code)
            return isinstance(error, NoReply) or (tries > 1 and self.dead is None)
        return True

    # ---- during the call ----

    async def knowledge(self, question: str, k: int = 3) -> list[str]:
        """The texts for a question, within 2.5 s. An empty list means "not known now", never "there is
        none"."""
        query = question.replace("\0", "").strip()[:_MAX_QUERY].strip()
        if not query:
            return []
        try:
            data = await self.post("knowledge", encode({"query": query, "k": k}), 2.5)
        except (AppError, UnicodeEncodeError):
            return []
        chunks = data.get("chunks")
        if data.get("partial") is not False or not isinstance(chunks, list):
            return []
        return [chunk for chunk in chunks if isinstance(chunk, str)]

    async def act(
        self,
        name: str,
        step: str,
        values: Mapping[str, Any],
        post_answered: Callable[[], Awaitable[None]],
    ) -> ActionReply:
        """One action, for up to 30 s. Every try carries the same step, so the app does it at most once.

        A no after a try whose end is unknown is `uncertain`: that try may have done it.
        """
        try:
            body = encode({"step": step, "input": values})
        except (TypeError, ValueError):  # a lone surrogate or NaN from the model
            return ActionReply("not_done", "invalid", error="invalid")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + ACTION_SECONDS
        unsure, failures = False, 0
        while True:
            began = loop.time()
            wait = ACTION_DELAYS[min(failures, len(ACTION_DELAYS) - 1)]
            try:
                return _action_reply(
                    await self.post(f"actions/{name}", body, min(ACTION_TRY_SECONDS, deadline - began))
                )
            except NoReply as error:
                code = error.code
                unsure = unsure or error.status != 429  # 429 comes before any work
                if error.status is None:
                    wait = max(0.25, began + wait - loop.time())  # after a slow try almost at once
                wait = max(wait, error.retry_after)
            except Refused as error:
                code = error.code
                if code != "not_answered":
                    return ActionReply("uncertain" if unsure else "not_done", code, error=code)
                await post_answered()
                wait = wait if failures else 0.0
            if loop.time() + wait >= deadline:
                return ActionReply("uncertain" if unsure else "not_done", code)
            await asyncio.sleep(wait)
            failures += 1

    async def finish(self, payload: Mapping[str, object], deadline: float) -> FinishResult:
        data = await self.post_until(deadline, "finish", payload)
        missing = data.get("missing_turns")
        ranges = tuple(
            (pair[0], pair[1])
            for pair in (missing if isinstance(missing, list) else [])
            if isinstance(pair, list) and len(pair) == 2 and all(type(n) is int for n in pair)
        )
        return FinishResult(str(data.get("status")), ranges, str(data.get("recording")))


async def until[T](deadline: float, one_try: Callable[[float], Awaitable[T]]) -> T:
    """Runs one_try(seconds left) again after every NoReply, with the waits of RETRY_DELAYS, until
    `deadline` (loop time).

    Raises the last NoReply when the time is over, and any other error at once.
    """
    loop = asyncio.get_running_loop()
    failures = 0
    while True:
        try:
            return await one_try(max(0.001, deadline - loop.time()))
        except NoReply as error:
            wait = retry_wait(failures, error)
            if loop.time() + wait >= deadline:
                raise
        await asyncio.sleep(wait)
        failures += 1


def retry_wait(failures: int, error: AppError) -> float:
    return max(RETRY_DELAYS[min(failures, len(RETRY_DELAYS) - 1)], error.retry_after)


# ---- reading replies ----


def _get(data: Mapping[str, Any], name: str, *kinds: type) -> Any:
    """The field, when it has exactly one of these types. True is not a number here."""
    value = data[name]
    if type(value) not in kinds:
        raise TypeError(name)
    return value


def _grant(data: Mapping[str, Any]) -> Grant:
    token = _get(data, "token", str)
    if not re.fullmatch(r"bvt_[A-Za-z0-9_-]{43}", token):
        raise ValueError("token")
    call_id = data.get("call_id")  # an older app sends none, and a wrong one never fails the call
    grant = Grant(
        token=token,
        expires_at_ms=_get(data, "expires_at_ms", int),
        started_at_ms=_get(data, "started_at_ms", int),
        max_call_seconds=_get(data, "max_call_seconds", int),
        channel=_get(data, "channel", str),
        direction=_get(data, "direction", str),
        purpose=_get(data, "purpose", str),
        reissued=_get(data, "reissued", bool) if "reissued" in data else False,
        answered_at_ms=_get(data, "answered_at_ms", int, type(None)) if "answered_at_ms" in data else None,
        next_seq=_get(data, "next_seq", int) if "next_seq" in data else 0,
        call_id=call_id if isinstance(call_id, str) and _UUID.fullmatch(call_id) else None,
    )
    if grant.max_call_seconds <= 0 or grant.next_seq < 0:
        raise ValueError("limits")
    return grant


def _fallback(data: Mapping[str, Any]) -> Fallback | None:
    """The optional `fallback` of a refusal. Anything not usable is none: the call then ends as without it."""
    value = data.get("fallback")
    if value is None:
        return None

    def words(name: str) -> str:
        text: str = _get(value, name, str)
        if len(text) > _MAX_FALLBACK or not text.strip():
            raise ValueError(name)
        return text

    with contextlib.suppress(KeyError, TypeError, ValueError):
        mode, language = _get(value, "mode", str), _get(value, "language", str)
        voice = value.get("voice")
        if mode in ("message", "forward") and language in LANGUAGES:
            made = Fallback(language, voice if isinstance(voice, str) else None, words("text"))
            if mode == "message":
                return made
            if _MOBILE.fullmatch(number := _get(value, "transfer_to", str)):
                return replace(made, transfer_to=number, failed_text=words("failed_text"))
    log_event("fallback_unusable", level=logging.WARNING)
    return None


def _texts(data: Mapping[str, Any], name: str) -> tuple[str, ...]:
    values = _get(data, name, list)
    if not all(isinstance(value, str) for value in values):
        raise TypeError(name)
    return tuple(values)


def _action_reply(data: Mapping[str, Any]) -> ActionReply:
    state, code, found = data.get("state"), data.get("code"), data.get("data")
    if state not in _ACTION_STATES or not isinstance(code, str) or not re.fullmatch(r"[a-z0-9_]{1,60}", code):
        raise NoReply("bad_reply", 200)
    ref = data.get("id")
    return ActionReply(
        state, code, found if isinstance(found, dict) else None, id=ref if isinstance(ref, str) else None
    )


def _actions(data: Mapping[str, Any]) -> tuple[Action, ...]:
    """What cannot be read costs that action, never the call. An app without the field has none."""
    values = data.get("actions")
    found: dict[str, Action] = {}
    unreadable = 0
    for value in values if isinstance(values, list) else ():
        try:
            choices = _get(value, "choices", list, type(None))
            action = Action(
                _get(value, "name", str),
                _get(value, "description", str),
                _get(value, "input_schema", dict),
                None if choices is None else tuple(choices),
            )
        except (KeyError, TypeError):
            unreadable += 1
            continue
        schema = action.input_schema
        # The provider refuses a whole request for one tool whose input is not an object.
        is_object = schema.get("type") == "object" and isinstance(schema.get("properties", {}), dict)
        if is_object and _ACTION_NAME.fullmatch(action.name) and action.name not in _OWN_TOOLS:
            found[action.name] = action
        else:
            unreadable += 1
    if unreadable:
        log_event("action_unreadable", level=logging.WARNING, count=unreadable)
    return tuple(found.values())


def _earlier_calls(data: Mapping[str, Any]) -> tuple[EarlierCall, ...]:
    """The optional `memory`. What cannot be read is left out, and never costs the call."""
    memory = data.get("memory")
    values = memory.get("earlier_calls") if isinstance(memory, dict) else memory
    found: list[EarlierCall] = []
    for value in values if isinstance(values, list) else ():
        with contextlib.suppress(KeyError, TypeError):
            summary = _get(value, "summary", str)[:_MAX_SUMMARY]
            found.append(EarlierCall(_get(value, "date", str), _get(value, "outcome", str), summary))
    if values is not None and (not isinstance(values, list) or len(found) < len(values)):
        log_event("memory_unreadable", level=logging.WARNING)
    return tuple(found[:_MAX_EARLIER])


def _today(data: Mapping[str, Any]) -> date | None:
    """The optional `today`, only as YYYY-MM-DD."""
    text = data.get("today")
    if text is None:
        return None
    with contextlib.suppress(TypeError, ValueError):
        if (day := date.fromisoformat(text)).isoformat() == text:
            return day
    log_event("today_unreadable", level=logging.WARNING)
    return None


def _opt_out(data: Mapping[str, Any]) -> OptOut | None:
    """The optional `opt_out`. Without it the call offers no way to ask for no more calls."""
    value = data.get("opt_out")
    if value == "number" or value == "hidden":
        return value
    if value is not None:
        log_event("opt_out_unreadable", level=logging.WARNING)
    return None


def _fitting(goals: list[Goal]) -> tuple[Goal, ...]:
    """Within the size: choices go first, from the last goal on, then the last goals."""

    def too_big() -> bool:
        texts = (text for goal in goals for text in (goal.kind, goal.label, *(goal.choices or ())))
        return sum(len(text.encode(errors="replace")) for text in texts) > _MAX_GOAL_BYTES

    for at in reversed(range(len(goals))):
        if not too_big():
            break
        goals[at] = replace(goals[at], choices=None)
    while too_big():
        goals.pop()
    return tuple(goals)


def _goals(data: Mapping[str, Any]) -> tuple[Goal, ...]:
    """The optional `capture_goals`, read as `memory` is."""
    values = data.get("capture_goals")
    found: list[Goal] = []
    for value in values if isinstance(values, list) else ():
        with contextlib.suppress(KeyError, TypeError):
            choices = None if value["choices"] is None else _texts(value, "choices")[:_MAX_CHOICES]
            found.append(
                Goal(
                    _get(value, "kind", str),
                    _get(value, "label", str)[:_MAX_LABEL],
                    None if choices is None else tuple(choice[:_MAX_CHOICE] for choice in choices),
                )
            )
    if values is not None and (not isinstance(values, list) or len(found) < len(values)):
        log_event("goals_unreadable", level=logging.WARNING)
    return _fitting(found[:_MAX_GOALS])


# What the honest opening says and what would hide it. The app refuses these too (src/lib/voice/words.ts).
# NOT CHECKED YET: a native speaker must read the Hindi and Telugu words.
_PROTECTED = re.compile(
    r"(?<![a-z0-9])(?:a[\s.-]{0,2}i|artificial|assistants?|humans?|robots?|record(?:ed|ings?))(?![a-z0-9])"
    r"|(?<![\u0900-\u097f])(?:ए[\s.]{0,2}आई|सहायक|असिस्टेंट|इंसान|इन्सान|मनुष्य|रोबोट|रिकॉर्ड|रिकार्ड)"
    r"|(?<![\u0c00-\u0c7f])(?:ఏ[\s.]{0,2}ఐ|సహాయక|అసిస్టెంట|మనిషి|మనుషు|రోబో|రికార్డ)"
)


def _protected(word: str) -> bool:
    """A word of the honest opening, or the emergency number."""
    plain = re.sub("[\u200c\u200d\u093c]", "", unicodedata.normalize("NFKD", word)).casefold()
    digits = "".join(str(int(ch)) if ch.isdecimal() else ch for ch in plain)
    return "112" in digits or _PROTECTED.search(plain) is not None


def _word(value: Any) -> Word:
    word, say = _get(value, "word", str).strip(), _get(value, "say", dict)
    if len(word) > _MAX_WORD or _protected(word):
        raise ValueError("word")
    said = {language: _get(say, language, str).strip() for language in LANGUAGES if language in say}
    one_line = word.translate({0x200C: None, 0x200D: None}).isprintable()
    if not (one_line and any(ch.isalpha() for ch in word)):
        raise ValueError("word")
    for text in said.values():
        # Letters, marks, spaces and joiners only: with a digit it could change an amount.
        fits = all(ch in " \u200c\u200d" or unicodedata.category(ch)[0] in "LM" for ch in text)
        if not (len(text) <= _MAX_SAY and fits and any(ch.isalpha() for ch in text)):
            raise ValueError("say")
    return Word(word, said)


def _words(data: Mapping[str, Any]) -> tuple[Word, ...]:
    """The optional `words`, read as `memory` is."""
    values = data.get("words")
    found: list[Word] = []
    for value in values[:_MAX_WORDS] if isinstance(values, list) else ():
        with contextlib.suppress(KeyError, TypeError, ValueError, AttributeError):
            found.append(_word(value))
    if values is not None and (not isinstance(values, list) or len(found) < len(values)):
        log_event("words_unreadable", level=logging.WARNING)
    return tuple(found)


def _session_info(data: Mapping[str, Any]) -> SessionInfo:
    agent, notice = _get(data, "agent", dict), _get(data, "notice", dict)
    recording, limits = _get(data, "recording", dict), _get(data, "limits", dict)
    return SessionInfo(
        agent_name=_get(agent, "name", str),
        instructions=_get(agent, "instructions", str),
        greeting=_get(agent, "greeting", str, type(None)),
        language=_get(agent, "language", str),
        switch_languages=_texts(agent, "switch_languages"),
        voice_name=_get(agent, "voice_name", str, type(None)),
        speed=float(_get(agent, "speed", int, float)),
        formality=_get(agent, "formality", str),
        chat_model=_get(agent, "chat_model", str),
        ai_text=_get(notice, "ai_text", str),
        recording_text=_get(notice, "recording_text", str),
        recording_enabled=_get(recording, "enabled", bool),
        recording_max_bytes=_get(recording, "max_bytes", int),
        max_call_seconds=_get(limits, "max_call_seconds", int),
        silence_seconds=float(_get(limits, "silence_seconds", int, float)),
        knowledge_pack=_texts(data, "knowledge_pack"),
        knowledge_cut=_get(data, "knowledge_cut", bool),
        actions=_actions(data),
        today=_today(data),
        goals=_goals(data),
        earlier_calls=_earlier_calls(data),
        words=_words(data),
        opt_out=_opt_out(data),
    )
