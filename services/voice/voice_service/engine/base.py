"""The engine adapter (design 3.7), and the few things a call and an engine both touch.

Nothing here imports LiveKit or Sarvam. Everything outside the engine stays the same for any engine:
grant, opener rule, silence, time limit, queue, recording, finish.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal, Protocol

Speaker = Literal["caller", "agent"]
Part = Literal["stt", "llm", "tts"]
CallerKind = Literal["sip", "browser"]
Language = Literal["hi-IN", "en-IN", "te-IN"]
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

    def is_connected(self) -> bool: ...  # our own connection to the room
    def other_agent_present(self) -> bool: ...
    def created_at(self) -> float | None: ...  # unix seconds, as LiveKit's job reports it
    async def wait_for_caller(self, kind: CallerKind) -> Caller: ...  # waits; the call sets the limit
    async def caller_gone(self) -> Gone: ...  # returns when there is no caller any more, and why
    def subscribe_caller(self) -> None: ...  # with the engine's start, this answers the call
    async def delete(self) -> None: ...  # one try of DeleteRoom; may raise RoomNotFound
    async def remove_caller(self) -> None: ...  # one try of RemoveParticipant
    async def sip_header_names(self) -> list[str]: ...  # names only, never a value (design 8.3)
    def shutdown(self) -> None: ...  # leaves the room and ends the job; saving starts after it


# ---- the adapter ----


class EngineEvents(Protocol):
    def turn(self, turn: Turn) -> None: ...  # a finished sentence of caller or agent, fixed lines included
    def activity(self, who: Speaker, speaking: bool) -> None: ...
    def replying(self, busy: bool) -> None: ...  # a reply is being made; the silence clock waits
    def usage(self, totals: Usage) -> None: ...
    def end_requested(self) -> None: ...  # the model used end_call (3.16)
    # final: this part gave up for this reply. Not final: it was started again.
    def problem(self, part: Part, final: bool) -> None: ...
    async def look_up(self, question: str) -> tuple[str, ...]: ...  # (): nothing is known (3.10)


class Engine(Protocol):
    name: str  # stored as voice_calls.engine

    async def prepare(self, call: CallSettings) -> None: ...  # may raise EngineNotReady
    async def start(self, room: CallRoom, events: EngineEvents) -> None: ...  # publishes: answers the call
    async def say(self, line: FixedLine, interruptible: bool) -> bool: ...  # True: played to the end
    def wrap_up(self) -> None: ...  # finish the sentence, start no new subject (3.13)
    # Silent within 200 ms. The last turns may still be reported until its session has closed.
    async def stop(self) -> None: ...


# A line that cannot be interrupted is said at once: whatever the engine is saying stops first.
