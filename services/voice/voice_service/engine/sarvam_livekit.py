"""The engine `sarvam_livekit`: a LiveKit agent session with Sarvam's hearing, model and voice (3.7, 3.8).

Only this file and main.py touch LiveKit. The rules of a call (opener, silence, limit, ending, queue) are in
call.py and never here. Settings follow Sarvam's LiveKit guide and the CA-0 agent until the CA-0 shake-down
names a winner.

Nothing here writes spoken text, a number or a provider's error text to a log.
"""

import asyncio
import logging
from collections.abc import AsyncIterable, AsyncIterator, Callable, Coroutine, Set
from contextlib import suppress
from typing import Any, Protocol

from livekit import rtc
from livekit.agents import (
    AMD,
    Agent,
    AgentSession,
    AMDReason,
    APIConnectOptions,
    APIError,
    APIStatusError,
    RunContext,
    StopResponse,
    function_tool,
    room_io,
    tokenize,
)
from livekit.agents.voice import SpeechHandle, io
from livekit.agents.voice.agent_session import SessionConnectOptions
from livekit.plugins import krisp, sarvam

from ..language import language_of, look_ahead
from ..limits import MACHINE_SECONDS
from ..opener import GREETING
from ..prompt import (
    ACTION_STARTED,
    ACTION_TELL,
    FOUND,
    NOTHING_FOUND,
    STILL_WORKING,
    UNSPOKEN_STARTED,
    WRAP_UP,
    build_prompt,
    information,
)
from ..quiet_logs import log_event
from ..spoken import HELD, speak, spoken
from ..voices import HEARING_MODEL, VOICE_MODEL, Voice, default_voice, pick_voice
from .base import (
    LANGUAGES,
    UNSPOKEN,
    Acted,
    Action,
    CallRoom,
    CallSettings,
    EngineEvents,
    EngineNotReady,
    FixedLine,
    Language,
    Part,
    Turn,
    Usage,
)

merge_keyterms: Any
try:
    from livekit.plugins.sarvam._utils import merge_keyterms
except ImportError:  # a private part of the plugin: key_terms() does without it
    merge_keyterms = None

NAME = "sarvam_livekit"
RATE = 24_000  # the voice's own rate; the recording uses the same, so nothing is converted
FRAME_SECONDS = 0.1  # ready-made sound is handed over in pieces, so an interruption stops it quickly
STOP_SECONDS = 0.2
TEMPERATURE = 0.6
SILENCE_WINDOW_MS = 400
# The session never gives up by itself: after how many failures a call ends is a rule of call.py.
MAX_ERRORS = 1000
REFUSED = (401, 402, 403)  # key refused or credit empty: trying again cannot help

OPENER_TRY = APIConnectOptions(max_retry=0, timeout=3.5)  # inside the 4 s the call gives the engine
LINE_TRY = APIConnectOptions(max_retry=1, retry_interval=0.2, timeout=4.0)
CHECKING = "checking"
STILL_WORKING_EVERY = 6.0  # a caller never waits longer for an action without a word
CLASSIFY_SECONDS = 5.0  # for one look at who answered; nobody waits for it
TELL_SECONDS = 20.0  # a goodbye waits at most this long for the words about a result

_PARTS: dict[str, Part] = {"stt_error": "stt", "llm_error": "llm", "tts_error": "tts"}


class LiveKitRoom(CallRoom, Protocol):
    """The room that main.py hands over: the CallRoom of base.py, and LiveKit's own object behind it."""

    rtc_room: rtc.Room


def pieces(frame: rtc.AudioFrame, seconds: float = FRAME_SECONDS) -> list[rtc.AudioFrame]:
    """One long frame as short ones."""
    data, width = bytes(frame.data), 2 * frame.num_channels
    step = max(1, round(frame.sample_rate * seconds)) * width
    return [
        rtc.AudioFrame(part, frame.sample_rate, frame.num_channels, len(part) // width)
        for part in (data[start : start + step] for start in range(0, len(data), step))
    ]


def key_terms(call: CallSettings) -> list[str] | None:
    """The words the caller will say, the agent's name first. A list that is too big, or one wrong term, would
    stop the call; the plugin's own function leaves out what does not fit."""
    terms = [term.strip()[:64].strip() for term in (call.agent_name, *(one.word for one in call.words))]
    try:
        merged: list[str] | None = merge_keyterms(None, terms, HEARING_MODEL)
        return merged
    except Exception:
        log_event("plugin_part_missing", level=logging.WARNING, status="keyterms")
        return terms[:1] if terms[0] else None


def heard_language(code: object) -> Language | None:
    """The language the recogniser reports, when it is one of ours."""
    start = str(code or "")[:2].lower()
    return next((language for language in LANGUAGES if language.startswith(start) and start), None)


class PlayedTap(io.AudioOutput):
    """Sits between the session and the room. Passes sound on unchanged and reports what was really played.

    Sound that was made but cut off by an interruption is never reported, so it is neither recorded nor
    counted as said.
    """

    def __init__(
        self,
        output: io.AudioOutput,
        played: Callable[[bytes, int, float], None],
        finished: Callable[[float | None], None],
    ) -> None:
        super().__init__(
            label="VoicePlayedTap",
            next_in_chain=output,
            sample_rate=output.sample_rate,
            capabilities=io.AudioOutputCapabilities(pause=True),
        )
        self._report = played
        self._finished = finished  # gets when an interrupted sentence fell silent, else None
        self._made = bytearray()
        self._rate = RATE
        self._span: tuple[float, float] | None = None
        self.segment: tuple[float, float, bool] | None = None  # start, end, interrupted of the last speech

    def take(self) -> tuple[float, float, bool] | None:
        segment, self.segment = self.segment, None
        return segment

    async def capture_frame(self, frame: rtc.AudioFrame) -> None:
        # Kept before it is passed on: the room may report playback while this call still waits.
        self._rate = frame.sample_rate
        self._made += bytes(frame.data)
        await super().capture_frame(frame)
        if self.next_in_chain:
            await self.next_in_chain.capture_frame(frame)

    def flush(self) -> None:
        super().flush()
        if self.next_in_chain:
            self.next_in_chain.flush()

    def clear_buffer(self) -> None:
        if self.next_in_chain:
            self.next_in_chain.clear_buffer()

    def on_playback_progressed(self, *, started_at: float, offset: float, duration: float) -> None:
        super().on_playback_progressed(started_at=started_at, offset=offset, duration=duration)
        part = bytes(self._made[2 * round(offset * self._rate) : 2 * round((offset + duration) * self._rate)])
        if part:
            self._report(part, self._rate, started_at)
        self._span = (self._span[0] if self._span else started_at, started_at + duration)

    def on_playback_finished(
        self, *, playback_position: float, interrupted: bool, synchronized_transcript: str | None = None
    ) -> None:
        if self._span:
            self.segment = (*self._span, interrupted)
        # LiveKit pauses first and calls it an interruption only at the caller's final words. So the end of
        # the played sound counts, not this moment.
        self._finished(self._span[1] if self._span and interrupted else None)
        self._made, self._span = bytearray(), None
        super().on_playback_finished(
            playback_position=playback_position,
            interrupted=interrupted,
            synchronized_transcript=synchronized_transcript,
        )


class Sentences(tokenize.basic.SentenceTokenizer):
    """LiveKit's own splitter. It sees the mark HELD of spoken.py, and the voice never gets it."""

    def stream(self, *, language: str | None = None) -> tokenize.SentenceStream:
        stream: Any = super().stream(language=language)
        split = stream._tokenize_fnc
        stream._tokenize_fnc = lambda text: [
            (sentence.replace(HELD, ""), start, end) for sentence, start, end in split(text)
        ]
        return stream


def use_our_splitter(tts: Any) -> bool:
    """The plugin has no public way for it. False: a private part is gone, and its own splitter stays."""
    try:
        works = Sentences().stream()._tokenize_fnc(f"{HELD}x") == [("x", 0, 2)]  # type: ignore[attr-defined]
        if works and hasattr(tts._opts, "word_tokenizer"):
            tts._opts.word_tokenizer = Sentences()
            return True
    except Exception:  # noqa: S110 - told below
        pass
    log_event("plugin_part_missing", level=logging.WARNING, status="splitter")
    return False


class CallAgent(Agent):
    """The model's side of the call. Before a reply is spoken, its first letters choose language and voice."""

    def __init__(self, engine: "SarvamLiveKitEngine", instructions: str, tools: list[Any]) -> None:
        super().__init__(instructions=instructions, tools=tools)
        self._engine = engine

    async def tts_node(self, text: AsyncIterable[str], model_settings: Any) -> AsyncIterator[rtc.AudioFrame]:
        start, whole = await look_ahead(text)
        self._engine.switch_to(start)
        # After the choice of the language: a listed word said in Telugu must not switch the voice.
        said = self._engine.spoken(whole)
        async for frame in Agent.default.tts_node(self, said, model_settings):
            yield frame


class SarvamLiveKitEngine:
    name = NAME

    def __init__(self, api_key: str) -> None:
        self._api_key = api_key
        self._call: CallSettings | None = None
        self._voices: dict[Language, Voice] = {}
        self._language: Language = "en-IN"
        self._prompt = ""
        self._marks = False  # only our splitter takes the mark HELD out again
        self._session: AgentSession | None = None
        self._agent: CallAgent | None = None
        self._line_tts: Any = None
        self._events: EngineEvents | None = None
        self._last_turns: EngineEvents | None = None  # also after stop(), until the session closed
        self._tap: PlayedTap | None = None
        self._source: rtc.AudioSource | None = None  # the sound of play_line()
        self._sounds: dict[FixedLine, rtc.AudioFrame] = {}
        self._tasks: set[asyncio.Task[Any]] = set()
        self._lines: list[SpeechHandle] = []  # fixed lines being said; say() reports their turns
        self._caller_tracks = 0
        self._heard: Language | None = None
        self._caller_from: float | None = None
        self._caller_to: float | None = None
        self._cut_at: float | None = None
        self._speaking = False
        self._telling: set[asyncio.Task[Any]] = set()  # actions whose result the caller has not heard yet
        self._last_reply: SpeechHandle | None = None  # the one in which the model used end_call
        self._refused_in: SpeechHandle | None = None  # the last one with an action that was not started
        self._not_done = 0  # told results that leave something open, such as a refusal
        self._reply_ms: list[int] = []
        self._stop_ms: list[int] = []
        self._usage: Any = None
        self._detector_tokens = (0, 0)  # its model is not the session's, so the session does not count it
        self._line_characters = 0  # fixed lines are made outside the session, so it does not count them

    # ---- before the answer: nothing here is heard by the caller ----

    async def prepare(self, call: CallSettings) -> None:
        """Builds the session and turns the opener into sound. Any failure means the call is not answered."""
        self._call, self._language = call, call.language
        self._voices = {language: default_voice(language) for language in LANGUAGES}
        self._voices[call.language] = pick_voice(call.voice_name, call.language)[0]
        voice = self._voices[call.language]
        self._prompt = build_prompt(call, voice.gender)
        try:
            self._line_tts = self.make_tts(voice, call.speed)
            self._session = self.make_session(call, voice)
            self._agent = CallAgent(
                self, self._prompt, [*self._tools(), *map(self._action_tool, call.actions)]
            )
            sounds = await asyncio.gather(*(self._sound(line, OPENER_TRY) for line in call.opener))
        except EngineNotReady:
            raise
        except Exception as error:
            raise EngineNotReady(self._code(error)) from None
        self._sounds.update(zip(call.opener, sounds, strict=True))
        if self._session.tts:
            self._session.tts.prewarm()
        # The goodbye and the "sorry" sentence, so the agent can end politely when speech is down later.
        self._spawn(self._save(call.saved))

    def make_tts(self, voice: Voice, speed: float) -> Any:
        made = sarvam.TTS(
            model=VOICE_MODEL,
            speaker=voice.name,
            target_language_code=voice.language,
            pace=speed,
            speech_sample_rate=RATE,
            output_audio_codec="linear16",
            min_buffer_size=30,
            max_chunk_length=150,
            api_key=self._api_key,
        )
        self._marks = use_our_splitter(made)
        return made

    def make_llm(self, call: CallSettings, temperature: float) -> Any:
        return sarvam.LLM(model=call.chat_model, temperature=temperature, api_key=self._api_key)

    def make_session(self, call: CallSettings, voice: Voice) -> AgentSession:
        return AgentSession(
            stt=sarvam.STTRealtime(
                keyterms=key_terms(call),
                model=HEARING_MODEL,
                language="auto",
                stream_type="fast",
                mode="transcribe",
                endpointing="vad",
                sample_rate=16000,
                vad_min_silence_ms=SILENCE_WINDOW_MS,
                api_key=self._api_key,
            ),
            llm=self.make_llm(call, TEMPERATURE),
            tts=self.make_tts(voice, call.speed),
            turn_handling={
                "turn_detection": "stt",  # the recogniser decides when the caller has finished
                "endpointing": {"mode": "fixed", "min_delay": 0.25, "max_delay": 2.0},
                "interruption": {
                    "enabled": True,
                    "mode": "vad",
                    "min_words": 1,
                    "false_interruption_timeout": 1.5,  # a cough: the sentence goes on
                    "resume_false_interruption": True,
                    # Keep listening during the notice. What is heard there is dropped by call.py.
                    "discard_audio_if_uninterruptible": False,
                },
                "preemptive_generation": {"enabled": True},
            },
            aec_warmup_duration=None,
            user_away_timeout=None,  # silence is a rule of call.py
            conn_options=SessionConnectOptions(
                stt_conn_options=APIConnectOptions(timeout=5),
                llm_conn_options=APIConnectOptions(max_retry=1, timeout=8),
                tts_conn_options=APIConnectOptions(max_retry=1, timeout=5),
                max_unrecoverable_errors=MAX_ERRORS,
            ),
        )

    def room_options(self, call: CallSettings) -> room_io.RoomOptions:
        phone = call.channel == "pstn"
        kind = (
            rtc.ParticipantKind.PARTICIPANT_KIND_SIP
            if phone
            else rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD
        )
        return room_io.RoomOptions(
            # Noise removal made for phone sound stays off for a browser's microphone.
            audio_input=room_io.AudioInputOptions(
                noise_cancellation=krisp.voice_isolation_telephony() if phone else None
            ),
            audio_output=room_io.AudioOutputOptions(sample_rate=RATE, num_channels=1),
            text_input=False,  # spoken text never goes to the room
            text_output=False,
            participant_kinds=[kind],
        )

    async def _sound(self, line: FixedLine, options: APIConnectOptions) -> rtc.AudioFrame:
        voice = self._voices[line.language]
        self._line_tts.update_options(target_language_code=line.language, speaker=voice.name)
        # The stream copies the options when it is made, so lines of two languages can be made side by side.
        # Only the greeting: the notices are spoken word for word, and our own sentences hold no name or code.
        words = self._call.words if self._call else ()
        text = spoken(line.text, words, line.language) if line.key == GREETING else line.text
        frame: rtc.AudioFrame = await self._line_tts.synthesize(text, conn_options=options).collect()
        if not frame.samples_per_channel:
            raise EngineNotReady()
        self._line_characters += len(text)
        return frame

    async def _save(self, lines: tuple[FixedLine, ...]) -> None:
        for line in lines:
            try:
                self._sounds[line] = await self._sound(line, LINE_TRY)
            except Exception as error:
                log_event("saved_line_failed", level=logging.WARNING, status=self._code(error))

    @staticmethod
    def _code(error: BaseException) -> str:
        if isinstance(error, APIStatusError) and error.status_code in REFUSED:
            return "provider_refused"
        return "engine_not_ready"

    # ---- the answer ----

    async def start(self, room: CallRoom, events: EngineEvents) -> None:
        """Publishes the agent's sound. With the room's subscription this answers the call."""
        session, agent, call = self._session, self._agent, self._call
        if session is None or agent is None or call is None:
            raise EngineNotReady()
        self._events = self._last_turns = events
        live: rtc.Room = room.rtc_room  # type: ignore[attr-defined]
        self._record_caller(live, room)
        session.on("user_state_changed", self._user_state)
        session.on("agent_state_changed", self._agent_state)
        session.on("user_input_transcribed", self._transcribed)
        session.on("conversation_item_added", self._item)
        session.on("error", self._error)
        session.on("close", self._closed)
        session.on("session_usage_updated", self._usage_updated)
        await session.start(
            agent, room=live, record=False, session_host=False, room_options=self.room_options(call)
        )
        # Before the first sound: nothing is said until say() is called.
        if session.output.audio is not None:
            sink = room.sound
            self._tap = PlayedTap(
                session.output.audio,
                lambda pcm, rate, started_at: sink.agent_sound(pcm, rate, started_at),
                self._playback_finished,
            )
            session.output.audio = self._tap

    def _record_caller(self, live: rtc.Room, room: CallRoom) -> None:
        """The caller's sound for the recording, as it arrives and before noise removal."""

        def record(track: Any, *_: Any) -> None:
            if track is not None and track.kind == rtc.TrackKind.KIND_AUDIO:
                # The stream is made here, not in the task, so no first frame is missed.
                stream = rtc.AudioStream(track, sample_rate=RATE, num_channels=1, frame_size_ms=20)
                self._spawn(self._read(stream, room, self._caller_tracks))
                self._caller_tracks += 1

        live.on("track_subscribed", record)
        # LiveKit then cuts the sentence itself, maybe before stop().
        live.on("participant_disconnected", self._not_cut_by_the_caller)
        for participant in live.remote_participants.values():
            for publication in participant.track_publications.values():
                record(publication.track)

    @staticmethod
    async def _read(stream: rtc.AudioStream, room: CallRoom, track: int) -> None:
        try:
            async for event in stream:
                room.sound.caller_sound(bytes(event.frame.data), RATE, track)
        finally:
            await stream.aclose()

    # ---- words that code speaks ----

    async def say(
        self, line: FixedLine, interruptible: bool, begun: Callable[[], None] | None = None
    ) -> bool:
        session = self._session
        if session is None or self._events is None:
            raise EngineNotReady()
        frame = self._sounds.get(line)
        if frame is None:
            try:
                frame = await self._sound(line, LINE_TRY)
            except Exception as error:
                log_event("line_failed", level=logging.WARNING, status=self._code(error))
                if self._call and line not in self._call.saved:
                    self._events.problem("tts", True)
                return False
        if not interruptible:
            # Said at once: whatever is being said stops first.
            self._not_cut_by_the_caller()
            with suppress(RuntimeError):
                await session.interrupt(force=True)
        # A reply of the model may still be playing, and its item takes its own segment. What is left from
        # before is not this line.
        before = self._tap.segment if self._tap else None
        handle = session.say(
            line.text, audio=_frames(frame, begun), allow_interruptions=interruptible, add_to_chat_ctx=True
        )
        self._lines.append(handle)
        try:
            await handle.wait_for_playout()
        except asyncio.CancelledError:
            handle.interrupt(force=True)  # else it is said later, behind the line it had to give way to
            raise
        finally:
            self._lines.remove(handle)
        segment = self._tap.segment if self._tap else None
        if self._tap is None or segment is None or segment is before:
            return False  # nothing of it was played
        self._tap.take()
        played = not (handle.interrupted or segment[2])
        self._events.turn(
            Turn("agent", line.text, segment[0], segment[1], line.language, not played, fixed=True)
        )
        return played

    # ---- who answered a call that we made (ca3-c) ----

    async def detect_machine(self) -> bool:
        """LiveKit's own detection, on the words the session hears anyway. It only listens: no reply waits."""
        session, call = self._session, self._call
        if session is None or call is None:
            raise EngineNotReady()
        # A model of its own: a failure of the session's model counts as a failure of the call and can end it.
        model = self.make_llm(call, 0.0)
        model.on("metrics_collected", self._detector_usage)
        try:
            # Never leave out `llm` or `stt`: LiveKit then sends the words and the sound to other suppliers.
            # The call has waited for the answer; until AMD has seen it too, the session would hear nothing.
            async with AMD(
                session,
                llm=model,
                stt=None,
                gate_replies=False,
                wait_until_answered=False,
                timeout=MACHINE_SECONDS,
                inference_timeout=CLASSIFY_SECONDS,
            ) as detector:
                result = await detector.execute()
        finally:
            await model.aclose()
        sure = result.reason is AMDReason.FINISHED
        found = (result.category if sure else result.reason).value
        log_event("who_answered", status=found.replace("-", "_"))
        return sure and found.startswith("machine-")

    def _detector_usage(self, metrics: Any) -> None:
        tokens_in, tokens_out = self._detector_tokens
        self._detector_tokens = (tokens_in + metrics.prompt_tokens, tokens_out + metrics.completion_tokens)
        if self._events:
            self._events.usage(self.totals())

    # ---- a caller whom no agent answers (ca3-b) ----

    async def make_line(self, line: FixedLine, voice_name: str) -> float:
        voice = self._voices[line.language] = pick_voice(voice_name, line.language)[0]
        try:
            if self._line_tts is None:
                self._line_tts = self.make_tts(voice, 1.0)
            frame = self._sounds[line] = await self._sound(line, LINE_TRY)
        except EngineNotReady:
            raise
        except Exception as error:
            raise EngineNotReady(self._code(error)) from None
        return frame.duration

    async def play_line(self, room: CallRoom, line: FixedLine) -> None:
        """Only a sound track. An agent session would bring hearing and a model with it."""
        frame = self._sounds[line]
        if self._source is None:
            live: rtc.Room = room.rtc_room  # type: ignore[attr-defined]
            self._source = rtc.AudioSource(RATE, 1)
            published = await live.local_participant.publish_track(
                rtc.LocalAudioTrack.create_audio_track("message", self._source),
                rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE),
            )
            await published.wait_for_subscription()  # or the phone misses the first words
        for piece in pieces(frame):
            await self._source.capture_frame(piece)
        await self._source.wait_for_playout()

    def wrap_up(self) -> None:
        if self._agent:
            self._spawn(self._agent.update_instructions(f"{self._prompt}\n\n{WRAP_UP}"))

    async def stop(self) -> None:
        session, self._events = self._session, None
        if session is None:
            return
        self._not_cut_by_the_caller()
        with suppress(RuntimeError, TimeoutError):
            async with asyncio.timeout(STOP_SECONDS):
                await session.interrupt(force=True)
        for task in list(self._tasks):
            task.cancel()
        self._spawn(session.aclose())  # LiveKit waits for it when the job ends

    # ---- language (3.14) ----

    def switch_to(self, start: str) -> None:
        """The first letters of a reply decide the language, and the voice follows."""
        call, session = self._call, self._session
        if call is None or session is None or session.tts is None:
            return
        self._language = language_of(start, self._language, call.allowed_languages)
        session.tts.update_options(  # type: ignore[attr-defined]
            target_language_code=self._language, speaker=self._voices[self._language].name
        )

    def spoken(self, text: AsyncIterable[str]) -> AsyncIterator[str]:
        """A reply as the voice gets it. The conversation and the turn keep the original."""
        return speak(text, self._call.words if self._call else (), self._language, self._marks)

    # ---- the tools of every call (3.10, 3.16), and stop_calls (ca3-d) ----

    def _tools(self) -> list[Any]:
        async def look_up(question: str) -> str:
            self._spawn(self._looked_up(question))
            return CHECKING  # at once, so the reply never waits

        async def end_call(context: RunContext) -> None:
            self._last_reply = context.speech_handle  # it may still start an action: told() waits for it
            if self._events:
                self._events.end_requested()
            raise StopResponse()  # the model says nothing more; code speaks the goodbye

        async def stop_calls() -> None:
            if self._last_turns:  # also while the call is ending
                self._last_turns.stop_calls()
            raise StopResponse()  # code answers: only it knows whether the app took the wish

        finished = "the caller has clearly finished"
        if self._call and self._call.outbound:
            finished += ", has no time now or is not interested"
        tools = [
            function_tool(
                look_up,
                name="look_up",
                description="Searches the knowledge of the business for the answer to the caller's question.",
            ),
            function_tool(
                end_call,
                name="end_call",
                description=f"Ends the call. Only when {finished}. No arguments.",
            ),
        ]
        if self._call and self._call.opt_out:
            tools.append(
                function_tool(
                    stop_calls,
                    name="stop_calls",
                    description="The caller clearly asks this business not to phone them any more. "
                    "No arguments.",
                )
            )
        return tools

    async def _looked_up(self, question: str) -> None:
        events, session = self._events, self._session
        if events is None or session is None:
            return
        chunks = await events.look_up(question)
        if self._events is None:
            return  # the call is over
        found = f"{FOUND}\n{information('looked_up', '\n---\n'.join(chunks))}" if chunks else NOTHING_FOUND
        with suppress(RuntimeError):  # the session is closing
            session.generate_reply(instructions=found, tool_choice="none")  # said at the next pause

    # ---- actions during the call (ca2-b) ----

    def _action_tool(self, action: Action) -> Any:
        async def run(raw_arguments: dict[str, object], context: RunContext) -> str:
            if self._events is None:
                raise StopResponse()  # the call is over
            work = self._events.act(action.name, raw_arguments)
            if isinstance(work, Acted):
                if not work.done and action.name not in UNSPOKEN:
                    self._refused_in = context.speech_handle
                return work.text
            # At once, so an interruption finds no running tool that it could cancel.
            telling = self._spawn(self._acted(action.name, work))
            if action.name in UNSPOKEN:
                return UNSPOKEN_STARTED
            self._telling.add(telling)
            telling.add_done_callback(self._telling.discard)
            return ACTION_STARTED

        schema = {key: value for key, value in action.input_schema.items() if key != "$schema"}
        return function_tool(
            run, raw_schema={"name": action.name, "description": action.description, "parameters": schema}
        )

    async def _acted(self, name: str, work: asyncio.Task[Acted]) -> None:
        # wait() does not cancel the work when this task is cancelled.
        while not (await asyncio.wait({work}, timeout=STILL_WORKING_EVERY))[0]:
            if name not in UNSPOKEN and not self._speaking:
                self._reply(STILL_WORKING)
        acted, agent = work.result(), self._agent
        if self._events is None or agent is None:
            return  # the call is over
        # Kept in the conversation: a later step needs it, also when the caller cuts the answer off.
        history = agent.chat_ctx.copy()
        history.add_message(role="system", content=acted.text)
        await agent.update_chat_ctx(history)
        if name not in UNSPOKEN:
            said = await self._played(self._reply(ACTION_TELL, acted.tools))
            # After the words, so a goodbye asked for meanwhile sees it.
            self._not_done += not (acted.done and said)

    @staticmethod
    async def _played(handle: SpeechHandle | None) -> bool:
        """False: it never began, took too long or failed. Waiting for a reply raises nothing by itself."""
        if handle is None:
            return False
        try:
            async with asyncio.timeout(TELL_SECONDS):
                await handle.wait_for_playout()
        except TimeoutError:
            return False
        return handle.exception() is None

    async def told(self) -> bool:
        before = self._not_done
        # Every tool that this reply uses has started when it is over, also one after end_call.
        await self._played(self._last_reply)
        if self._last_reply is not None and self._refused_in is self._last_reply:
            return False  # one of the wishes in that reply was not even started
        while self._telling:
            await asyncio.wait(set(self._telling))
        return self._not_done == before

    def _reply(self, instructions: str, tools: tuple[str, ...] = ()) -> SpeechHandle | None:
        options: dict[str, Any] = {"tools": list(tools)} if tools else {"tool_choice": "none"}
        if self._session:
            with suppress(RuntimeError):  # the session is closing
                return self._session.generate_reply(instructions=instructions, **options)
        return None

    def remove_actions(self, names: Set[str]) -> None:
        if self._agent:
            self._spawn(self._agent.update_tools([t for t in self._agent.tools if t.id not in names]))

    # ---- what the session reports ----

    def _user_state(self, event: Any) -> None:
        at = event.speech_timestamp or event.created_at
        speaking = event.new_state == "speaking"
        if speaking:
            self._caller_from = self._caller_from or at
            if self._speaking:
                self._cut_at = at  # the newest: after a cough the sentence went on
        elif event.old_state == "speaking":
            self._caller_to = at
        if self._events:
            self._events.activity("caller", speaking)

    def _not_cut_by_the_caller(self, *_: Any) -> None:
        """Forgets an earlier sound of the caller, so it is not taken for what stops the agent next."""
        self._cut_at = None

    def _agent_state(self, event: Any) -> None:
        self._speaking = event.new_state == "speaking"
        if self._speaking:
            self._not_cut_by_the_caller()  # a cough only paused the sentence, and it goes on
        if self._events:
            self._events.activity("agent", self._speaking)
            self._events.replying(event.new_state == "thinking")

    def _transcribed(self, event: Any) -> None:
        if event.is_final:
            self._heard = heard_language(event.language) or self._heard

    def _playback_finished(self, silent_at: float | None) -> None:
        if silent_at is not None and self._cut_at is not None:
            delay = round((silent_at - self._cut_at) * 1000)
            if 0 <= delay <= 10_000:
                self._stop_ms.append(delay)
        self._cut_at = None

    def _item(self, event: Any) -> None:
        item, events = event.item, self._last_turns
        role = getattr(item, "role", None)
        if events is None or role not in ("user", "assistant"):
            return
        text = (item.text_content or "").strip()
        metrics = item.metrics or {}
        if role == "user":
            started = metrics.get("started_speaking_at") or self._caller_from or item.created_at
            ended = max(metrics.get("stopped_speaking_at") or self._caller_to or started, started)
            self._caller_from = self._caller_to = None
            if text:
                events.turn(Turn("caller", text, started, ended, self._heard))
            return
        # LiveKit puts the item on its speech before it reports it. say() reports its own lines.
        if any(item is said for handle in self._lines for said in handle.chat_items):
            return
        segment = self._tap.take() if self._tap else None
        if not text or segment is None:
            return  # nothing of this reply was played
        if (delay := metrics.get("e2e_latency")) is not None:
            self._reply_ms.append(round(delay * 1000))
        interrupted = bool(item.interrupted or segment[2])
        events.turn(Turn("agent", text, segment[0], segment[1], self._language, interrupted))
        events.usage(self.totals())

    def _error(self, event: Any) -> None:
        self._problem(event.error)

    def _closed(self, event: Any) -> None:
        if event.error is not None:
            self._problem(event.error, final=True)
        self._last_turns = None

    def _problem(self, problem: Any, final: bool = False) -> None:
        part = _PARTS.get(getattr(problem, "type", ""))
        inner = getattr(problem, "error", None)
        refused = isinstance(inner, APIStatusError) and inner.status_code in REFUSED
        if refused:
            log_event("provider_refused", level=logging.ERROR, status=part or "other")
        if part is None:
            log_event("engine_error", level=logging.WARNING)
        elif self._events:
            # Sarvam's hearing never says "recoverable", but LiveKit opens it again after every APIError, and
            # call.py counts those breaks. After any other error LiveKit stops hearing for good.
            if part == "stt":
                gave_up = not isinstance(inner, APIError)
            else:
                gave_up = not getattr(problem, "recoverable", False)
            self._events.problem(part, final or refused or gave_up)

    def _usage_updated(self, event: Any) -> None:
        self._usage = event.usage
        if self._events:
            self._events.usage(self.totals())

    def totals(self) -> Usage:
        """Whole totals of the call so far."""
        seconds = None
        tokens_in, tokens_out = (tokens or None for tokens in self._detector_tokens)
        characters: int | None = self._line_characters or None
        for part in getattr(self._usage, "model_usage", None) or ():
            if part.type == "stt_usage":
                seconds = (seconds or 0.0) + part.audio_duration
            elif part.type == "tts_usage":
                characters = (characters or 0) + part.characters_count
            elif part.type == "llm_usage":
                tokens_in = (tokens_in or 0) + part.input_tokens
                tokens_out = (tokens_out or 0) + part.output_tokens
        return Usage(seconds, characters, tokens_in, tokens_out, tuple(self._reply_ms), tuple(self._stop_ms))

    def _spawn(self, work: Coroutine[Any, Any, Any]) -> asyncio.Task[Any]:
        task = asyncio.ensure_future(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task


async def _frames(
    frame: rtc.AudioFrame, begun: Callable[[], None] | None = None
) -> AsyncIterator[rtc.AudioFrame]:
    if begun:
        begun()  # LiveKit asks for the first piece only when everything before it was said
    for piece in pieces(frame):
        yield piece
