"""The engine adapter (design 3.7), and the few things a call and an engine both touch.

Nothing here imports LiveKit or Sarvam. Everything outside the engine stays the same for any engine:
grant, opener rule, silence, time limit, queue, recording, finish.
"""

import asyncio
from collections.abc import Callable, Mapping, Set
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Literal, Protocol

Speaker = Literal["caller", "agent"]
Part = Literal["stt", "llm", "tts"]
CallerKind = Literal["sip", "browser"]
Language = Literal["hi-IN", "en-IN", "te-IN"]
OptOut = Literal["number", "hidden"]  # may the caller ask for no more calls, and is their number known
Gone = Literal["left", "lost"]  # the caller left or the room was closed; our own connection was lost

LANGUAGES: tuple[Language, ...] = ("hi-IN", "en-IN", "te-IN")


class EngineNotReady(Exception):
    """The engine or the opener sound could not be prepared. `code` is a log code, never provider text."""

    def __init__(self, code: str = "engine_not_ready") -> None:
        super().__init__(code)
        self.code = code


class RoomNotFound(Exception):
    """The room is already gone. For ending a room this counts as done."""


# ---- what is said and heard ----


@dataclass(frozen=True)
class FixedLine:
    """Words that code speaks, never the model. `key` names the sentence; the text is spoken word for word."""

    key: str
    text: str
    language: Language


@dataclass(frozen=True)
class Turn:
    """A finished sentence. Times are unix seconds of what was really heard or played."""

    speaker: Speaker
    text: str
    started_at: float
    ended_at: float
    language: Language | None = None
    interrupted: bool = False
    fixed: bool = False  # a fixed line that code spoke, not a reply of the model


@dataclass(frozen=True)
class Usage:
    """Whole totals of the call so far, never additions."""

    stt_seconds: float | None = None
    tts_characters: int | None = None
    llm_input_tokens: int | None = None
    llm_output_tokens: int | None = None
    reply_ms: tuple[int, ...] = ()  # every reply delay so far
    stop_ms: tuple[int, ...] = ()  # every delay between the caller's first sound and the agent's silence


READS = frozenset({"customer_facts", "list_slots"})  # every other action changes something
UNSPOKEN = frozenset({"add_tag", "create_deal", "move_deal"})  # for the business: never told to the caller


@dataclass(frozen=True)
class Action:
    """One thing the model may do during this call, as `session` listed it (ca2-b)."""

    name: str
    description: str
    input_schema: Mapping[str, Any]
    choices: tuple[Any, ...] | None = field(default=None, repr=False)  # it may hold the caller's bookings


@dataclass(frozen=True)
class EarlierCall:
    """The short summary of an earlier call with the same, proven caller (ca2-c)."""

    date: str
    outcome: str
    summary: str = field(repr=False)


@dataclass(frozen=True)
class Goal:
    """Something the business would like to know about the caller (ca2-c)."""

    kind: str
    label: str
    choices: tuple[str, ...] | None = None


@dataclass(frozen=True)
class Word:
    """A name of the business, and per language how the voice should say it (ca2-d). Never in the prompt."""

    word: str
    say: Mapping[Language, str]


@dataclass(frozen=True)
class Acted:
    """What the model is told about an action, and the tools it may use at once in its answer."""

    text: str = field(repr=False)
    tools: tuple[str, ...] = ()
    # A goodbye may follow: it is done or simulated, or this asks again for what was done or still runs.
    done: bool = False


@dataclass(frozen=True)
class CallSettings:
    """The `session` reply after the checks of design 3.4. Made only by call.read_session()."""

    channel: Literal["pstn", "web_test"]
    agent_name: str  # a word the caller will say
    instructions: str
    greeting: str | None
    language: Language
    switch_languages: tuple[Language, ...]  # other allowed languages, without `language`
    voice_name: str  # always a known voice of `language`
    speed: float  # already within the allowed range
    formality: str
    chat_model: str  # always on the service's own list
    ai_text: str
    recording_text: str | None  # None when recording is off
    recording_max_bytes: int
    max_call_seconds: int
    silence_seconds: float
    knowledge_pack: tuple[str, ...]
    knowledge_cut: bool
    opener: tuple[FixedLine, ...]  # must be sound before the call is answered
    saved: tuple[FixedLine, ...]  # turned into sound early, so the agent can end politely without speech
    actions: tuple[Action, ...] = ()  # often none: then the model has no such tool
    today: date | None = None  # the workspace's own date, when the app sent it
    goals: tuple[Goal, ...] = ()
    earlier_calls: tuple[EarlierCall, ...] = field(default=(), repr=False)  # none unless the caller is proven
    words: tuple[Word, ...] = field(default=(), repr=False)
    opt_out: OptOut | None = None  # None: neither the tool nor the key exists in this call
    outbound: bool = False  # we phoned the person (ca3-c); the code still calls them the caller

    @property
    def recording_enabled(self) -> bool:
        return self.recording_text is not None

    @property
    def allowed_languages(self) -> tuple[Language, ...]:
        return (self.language, *self.switch_languages)


# ---- the room, as a call and an engine see it ----


@dataclass(frozen=True)
class Caller:
    identity: str  # never logged: it may hold the caller's number
    kind: CallerKind
    attributes: Mapping[str, str]


class SoundSink(Protocol):
    """Where an engine puts sound for the recording. PCM is 16-bit, one channel."""

    # A frame that has just arrived. After a reconnect the caller has a new track, with another number.
    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None: ...
    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None: ...  # really played


class CallRoom(Protocol):
    sound: SoundSink
    on_key: Callable[[str], None]  # gets each key the caller presses; never log it: it can be part of a code

    def is_connected(self) -> bool: ...  # our own connection to the room
    def other_agent_present(self) -> bool: ...
    def created_at(self) -> float | None: ...  # unix seconds, as LiveKit's job reports it
    async def wait_for_caller(self, kind: CallerKind) -> Caller: ...  # waits; the call sets the limit
    async def caller_gone(self) -> Gone: ...  # returns when there is no caller any more, and why
    # A phone that the app dials (ca3-c). It may still ring when it joins.
    async def wait_for_phone(self) -> Caller: ...
    async def phone_answered(self) -> None: ...  # returns when it was picked up, never otherwise
    def phone_states(self) -> Set[str]: ...  # each sip.callStatus it has had
    def why_left(self) -> str | None: ...  # LiveKit's name for the reason, None when it gave none we know
    def subscribe_caller(self) -> None: ...  # with the engine's start, this answers the call
    async def delete(self) -> None: ...  # one try of DeleteRoom; may raise RoomNotFound
    async def remove_caller(self) -> None: ...  # one try of RemoveParticipant
    def can_transfer(self) -> bool: ...  # the domain of the trunk is set
    # Sends the caller's own phone call to a number, once. Returns when it was taken; raises when it was not.
    async def transfer_caller(self, number: str, ring_seconds: float) -> None: ...
    async def sip_header_names(self) -> list[str]: ...  # names only, never a value (design 8.3)
    def shutdown(self) -> None: ...  # leaves the room and ends the job; saving starts after it


# ---- the adapter ----


class EngineEvents(Protocol):
    def turn(self, turn: Turn) -> None: ...  # a finished sentence of caller or agent, fixed lines included
    def activity(self, who: Speaker, speaking: bool) -> None: ...
    def replying(self, busy: bool) -> None: ...  # a reply is being made; the silence clock waits
    def usage(self, totals: Usage) -> None: ...
    def end_requested(self) -> None: ...  # the model used end_call (3.16)
    def stop_calls(self) -> None: ...  # the caller wants no more calls (ca3-d); code answers
    # final: this part gave up for this reply. Not final: it was started again.
    def problem(self, part: Part, final: bool) -> None: ...
    async def look_up(self, question: str) -> tuple[str, ...]: ...  # (): nothing is known (3.10)
    # An action of the model (ca2-b). A task: it was sent, and cancelling who waits for it changes nothing.
    # Acted: nothing was sent now.
    def act(self, name: str, values: Mapping[str, Any]) -> asyncio.Task[Acted] | Acted: ...


class Engine(Protocol):
    name: str  # stored as voice_calls.engine

    async def prepare(self, call: CallSettings) -> None: ...  # may raise EngineNotReady
    async def start(self, room: CallRoom, events: EngineEvents) -> None: ...  # publishes: answers the call
    # True: played to the end. `begun` is called when its own sound starts, which may be after other speech.
    async def say(
        self, line: FixedLine, interruptible: bool, begun: Callable[[], None] | None = None
    ) -> bool: ...
    # Listens beside the talk on a call we made (ca3-c), after start(). True: surely a machine; in doubt False
    async def detect_machine(self) -> bool: ...
    # Waits until the reply that asked for the end, and the result of every action, was said. False: one of
    # them left something open, such as a refusal or a result that could not be said.
    async def told(self) -> bool: ...
    # For a caller whom no agent answers (ca3-b). Both work without prepare() and start(): no hearing, no
    # model, no turns. make_line() gives the seconds of sound and may raise EngineNotReady; nothing is heard.
    async def make_line(self, line: FixedLine, voice_name: str) -> float: ...
    async def play_line(self, room: CallRoom, line: FixedLine) -> None: ...  # publishes: answers the call
    def wrap_up(self) -> None: ...  # finish the sentence, start no new subject (3.13)
    def remove_actions(self, names: Set[str]) -> None: ...  # the model loses these tools
    # Silent within 200 ms. The last turns may still be reported until its session has closed.
    async def stop(self) -> None: ...


# A line that cannot be interrupted is said at once: whatever the engine is saying stops first.
