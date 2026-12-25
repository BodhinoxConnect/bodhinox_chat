"""Records a call in memory as two-channel Ogg Opus: left is the caller, right is the agent (design 5.1).

Time zero of the file is the answer. Everything before the end of the spoken notice is silence.

- The caller is given before noise removal. A frame arrives when its sound ends, or later when the network
  held it up.
- The agent's sound is given only for what really played, and LiveKit reports that when the sentence is
  over. So
  encoding runs LAG seconds behind the call, and only those seconds are held as raw sound (about 9 MB).

It is the SoundSink of engine/base.py. A problem here never stops a call: the call then has no recording.
"""

import asyncio
import hashlib
import io
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field

import av
import numpy as np

from .quiet_logs import log_event

RATE = 24_000  # give sound at this rate; another one is converted in a simple way
BIT_RATE = 48_000
LAG = 90.0
CONTENT_TYPE = "audio/ogg"
_TICK = 5.0
_STEP = 2 * RATE  # samples encoded at once
_ROOM_LEFT = 64_000  # bytes kept free under the limit for the last pages
_JITTER = RATE // 50  # frames this close to each other are one flow

type _Sound = np.ndarray[tuple[int, ...], np.dtype[np.int16]]


@dataclass(frozen=True)
class Recording:
    data: bytes = field(repr=False)
    sha256: str
    seconds: float
    content_type: str = CONTENT_TYPE


class _Track:
    def __init__(self) -> None:
        self.frames: list[tuple[float, _Sound]] = []  # when it arrived, and the sound
        self.end = 0  # the sample after the last settled frame


class _OggOpus:
    """Stereo sound in, a file in memory out. Used by one thread at a time."""

    def __init__(self) -> None:
        self._file = io.BytesIO()
        self._container = av.open(self._file, "w", format="ogg")
        self._stream = self._container.add_stream("libopus", rate=RATE, layout="stereo")
        self._stream.codec_context.bit_rate = BIT_RATE
        self.samples = 0

    def add(self, block: _Sound) -> None:
        frame = av.AudioFrame.from_ndarray(block.reshape(1, -1), format="s16", layout="stereo")
        frame.sample_rate = RATE
        frame.pts = self.samples
        self._container.mux(self._stream.encode(frame))
        self.samples += len(block)

    def size(self) -> int:
        return self._file.getbuffer().nbytes

    def finish(self) -> bytes:
        self._container.mux(self._stream.encode(None))
        self._container.close()
        return self._file.getvalue()


class Recorder:
    """start() at the answer, notice_done() when the notice was played to its end, close() after the call."""

    def __init__(self, max_bytes: int, *, clock: Callable[[], float] = time.time) -> None:
        self._max_bytes = max_bytes
        self._clock = clock
        self._zero: float | None = None
        self._open_at: int | None = None  # the first sample that may hold sound
        self._tracks: dict[int, _Track] = {}
        self._agent: list[tuple[int, _Sound]] = []
        self._agent_end = 0
        self._done = 0  # samples given to the encoder
        self._late = False
        self._stopped = False  # full, failed, discarded or closed
        self._failed = False
        self._ogg: _OggOpus | None = None
        self._task: asyncio.Task[None] | None = None

    def start(self, answered_at: float) -> None:
        """`answered_at`: unix seconds. After a takeover the first agent's answer time; what it recorded is
        silence here."""
        if self._zero is None and not self._stopped:
            self._zero = answered_at
            self._task = asyncio.create_task(self._run())

    def notice_done(self, at: float | None = None) -> None:
        """The caller knows about the recording from this moment on."""
        if self._zero is not None and self._open_at is None:
            self._open_at = max(0, self._sample(self._clock() if at is None else at))

    # ---- SoundSink ----

    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None:
        """A frame that has just arrived. After a reconnect give the new track another number."""
        if self._zero is None or self._open_at is None or self._stopped:
            return
        self._tracks.setdefault(track, _Track()).frames.append((self._clock(), _samples(pcm, sample_rate)))

    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None:
        """Sound that was really played, and when it began."""
        if self._zero is None or self._open_at is None or self._stopped:
            return
        sound, start = _samples(pcm, sample_rate), self._sample(started_at)
        if abs(start - self._agent_end) <= RATE // 1000:  # two reports of one flow, apart only by rounding
            start = self._agent_end
        self._agent.append((start, sound))
        self._agent_end = start + len(sound)
        if start < self._done and not self._late:
            self._late = True
            log_event("recording_late_sound", level=logging.WARNING)

    # ---- the end ----

    async def close(self) -> Recording | None:
        """The file, or None: no answer, no complete notice, or a problem."""
        ended = self._clock()
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
        if self._zero is None or self._open_at is None or self._failed:
            self.discard()
            return None
        try:
            if not self._stopped:
                await self._encode_to(self._sample(ended))
            ogg, self._ogg = self._ogg, None
            if ogg is None or not ogg.samples:
                return None
            data = await asyncio.to_thread(ogg.finish)
            if len(data) > self._max_bytes:
                log_event("recording_too_large", level=logging.ERROR)
                return None
            return Recording(data, hashlib.sha256(data).hexdigest(), ogg.samples / RATE)
        except Exception as error:
            log_event("recording_failed", level=logging.ERROR, error=error)
            return None
        finally:
            self.discard()

    def discard(self) -> None:
        """Forgets all sound at once: the call was erased, or nothing may be kept."""
        self._stopped = True
        if self._task:
            self._task.cancel()
        self._tracks.clear()
        self._agent.clear()
        self._ogg = None

    # ---- inside ----

    def _sample(self, moment: float) -> int:
        return round((moment - (self._zero or 0.0)) * RATE)

    async def _run(self) -> None:
        try:
            while not self._stopped:
                await self._encode_to(self._sample(self._clock() - LAG))
                await asyncio.sleep(_TICK)
        except Exception as error:
            self._failed = True
            log_event("recording_failed", level=logging.ERROR, error=error)
            self.discard()

    async def _encode_to(self, end: int) -> None:
        while self._done < end and not self._stopped:
            ogg = self._ogg = self._ogg or _OggOpus()
            block = self._render(min(end, self._done + _STEP))
            # Shielded: a cancelled wait must not leave the thread writing while close() goes on.
            work = asyncio.ensure_future(asyncio.to_thread(ogg.add, block))
            try:
                await asyncio.shield(work)
            except asyncio.CancelledError:
                await asyncio.gather(work, return_exceptions=True)
                raise
            if ogg.size() + _ROOM_LEFT > self._max_bytes:
                log_event("recording_full", level=logging.WARNING, seconds=self._done / RATE)
                self._stopped = True
                self._tracks.clear()
                self._agent.clear()

    def _render(self, end: int) -> _Sound:
        """The next samples up to `end`, two channels. What is used up is forgotten."""
        begin, self._done = self._done, end
        block = np.zeros((end - begin, 2), dtype=np.int16)

        def write(channel: int, start: int, sound: _Sound) -> None:
            first = max(start, begin, self._open_at if self._open_at is not None else end)
            last = min(start + len(sound), end)
            if last > first:
                block[first - begin : last - begin, channel] = sound[first - start : last - start]

        for track in self._tracks.values():
            starts = self._settle(track)
            used = 0
            for start, (_, sound) in zip(starts, track.frames, strict=True):
                if start >= end:
                    break
                write(0, start, sound)
                if start + len(sound) <= end:
                    used += 1
                    track.end = start + len(sound)
            del track.frames[:used]
        for start, sound in self._agent:
            write(1, start, sound)
        self._agent = [(start, sound) for start, sound in self._agent if start + len(sound) > end]
        return block

    def _settle(self, track: _Track) -> list[int]:
        """Where each held frame belongs.

        Frames that were held up arrive late, many at one moment. They were spoken one after the other, so
        none ended
        later than the start of the next one. Going backwards from the newest frame gives each its real place.
        """
        starts: list[int] = []
        next_start = float("inf")
        for arrived, sound in reversed(track.frames):
            next_start = min(self._sample(arrived), next_start) - len(sound)
            starts.append(int(next_start))
        starts.reverse()
        end = track.end
        for i, (_, sound) in enumerate(track.frames):
            if abs(starts[i] - end) <= _JITTER:
                starts[i] = end
            end = starts[i] + len(sound)
        return starts


def _samples(pcm: bytes, sample_rate: int) -> _Sound:
    sound: _Sound = np.frombuffer(pcm, dtype=np.int16)
    if sample_rate != RATE and len(sound):
        count = round(len(sound) * RATE / sample_rate)
        places = np.arange(count) * (sample_rate / RATE)
        return np.interp(places, np.arange(len(sound)), sound).astype(np.int16)
    return sound.copy()
