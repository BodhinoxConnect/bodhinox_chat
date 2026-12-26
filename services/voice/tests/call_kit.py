"""One call with fakes, for the tests of call.py: fake app, room and engine, and a recorder that remembers."""

import asyncio
import hashlib
from typing import Any

from fakes import FakeEngine, FakeRoom, now
from fakes_app import CLAIM, FakeApp

from voice_service.call import Call
from voice_service.engine.base import Caller, Turn
from voice_service.recorder import Recording

MARKED_NUMBER = "+919876543210"
SIP = {
    "sip.callID": "SCL_test1",
    "sip.callIDFull": "id-1@provider.test",
    "sip.trunkID": "ST_test1",
    "sip.trunkPhoneNumber": "+918000000001",
    "sip.phoneNumber": MARKED_NUMBER,
    "sip.callStatus": "ringing",
}
WEB = '{"v":1,"claim":"' + CLAIM + '"}'


class TalkingEngine(FakeEngine):
    """Reports each fixed line as a turn, as a real engine does. A test speaks for caller and model."""

    stop_seconds = 0.0

    async def say(self, line: Any, interruptible: bool, begun: Any = None) -> bool:
        started = now()
        played = await super().say(line, interruptible, begun)
        if self.events:
            self.events.turn(Turn("agent", line.text, started, now(), line.language, not played, fixed=True))
        return played

    async def stop(self) -> None:
        await super().stop()
        await asyncio.sleep(self.stop_seconds)

    async def caller_says(self, text: str, seconds: float = 1.0, language: str = "en-IN") -> None:
        started = now()
        self.events.activity("caller", True)
        await asyncio.sleep(seconds)
        self.events.activity("caller", False)
        self.events.turn(Turn("caller", text, started, now(), language))  # type: ignore[arg-type]

    async def model_says(self, text: str, seconds: float = 1.0, language: str = "en-IN") -> None:
        started = now()
        self.events.replying(True)
        self.events.activity("agent", True)
        await asyncio.sleep(seconds)
        self.events.activity("agent", False)
        self.events.replying(False)
        self.events.turn(Turn("agent", text, started, now(), language))  # type: ignore[arg-type]


class SpyRecorder:
    """Stands for recorder.Recorder: what the call told it, and a small file at the end."""

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max_bytes
        self.started_at: float | None = None
        self.notice_at: float | None = None
        self.discarded = False
        self.closed = False

    def start(self, answered_at: float) -> None:
        self.started_at = answered_at

    def notice_done(self, at: float | None = None) -> None:
        self.notice_at = at

    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None:
        pass

    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None:
        pass

    def discard(self) -> None:
        self.discarded = True

    async def close(self) -> Recording | None:
        self.closed = True
        if self.discarded or self.started_at is None or self.notice_at is None:
            return None
        data = b"OggS" + b"\1" * 100
        return Recording(data, hashlib.sha256(data).hexdigest(), 1.0)


class Kit:
    def __init__(
        self, app: FakeApp, *, metadata: str | None = None, created_ago: float | None = 0.0, **more: Any
    ):
        self.app = app
        self.journal: list[Any] = []
        self.room = FakeRoom(
            created_at=None if created_ago is None else now() - created_ago, journal=self.journal
        )
        self.engine = TalkingEngine(self.journal)
        self.client = app.client()
        self.recorders: list[SpyRecorder] = []
        self.call = Call(
            self.room,
            self.client,
            self.engine,
            metadata=metadata,
            clock=now,
            make_recorder=self._recorder,  # type: ignore[arg-type]
            put=app.put,
            **more,
        )
        self.task: asyncio.Task[None] | None = None

    def _recorder(self, max_bytes: int) -> SpyRecorder:
        self.recorders.append(SpyRecorder(max_bytes))
        return self.recorders[-1]

    @property
    def recorder(self) -> SpyRecorder | None:
        return self.recorders[-1] if self.recorders else None

    def start(self, **attributes: str) -> None:
        """A phone call arrives and the job starts."""
        self.room.join(Caller("sip_" + MARKED_NUMBER, "sip", {**SIP, **attributes}))
        self.task = asyncio.create_task(self.call.run())

    def start_web(self, join_after: float | None = 0.5) -> None:
        self.task = asyncio.create_task(self.call.run())
        if join_after is not None:
            asyncio.get_running_loop().call_later(
                join_after, self.room.join, Caller("web-user", "browser", {})
            )

    async def over(self, save: bool = True) -> None:
        """Waits for the main function and runs the saving, as LiveKit does after shutdown."""
        assert self.task is not None
        await self.task
        if save:
            await self.call.save()

    async def run_to_end(self, **attributes: str) -> None:
        self.start(**attributes)
        await self.over()

    def said(self) -> list[str]:
        return [entry[1] for entry in self.journal if isinstance(entry, tuple) and entry[0] == "say"]

    @property
    def finish(self) -> dict[str, Any] | None:
        return self.app.finishes[0] if self.app.finishes else None

    def result(self) -> tuple[str, str, str] | None:
        body = self.finish
        return None if body is None else (body["outcome"], body["reason"], body["ended_by"])


def takeover(
    app: FakeApp, *, answered_ago: float | None = 30.0, started_ago: float = 40.0, next_seq: int = 7
) -> None:
    """The app's reply for a new agent after a crash."""
    app.started_at_ms = round((now() - started_ago) * 1000)
    answered = None if answered_ago is None else round((now() - answered_ago) * 1000)
    app.reissued = {"reissued": True, "answered_at_ms": answered, "next_seq": next_seq}
