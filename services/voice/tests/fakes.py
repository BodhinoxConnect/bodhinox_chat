"""Fake time, room and engine.

@fast runs an async test on a loop whose time is made up: a sleep of 15 minutes takes no time, and
timeouts, sleeps and
now() all agree. Use it for everything without a real network. A test with a real socket is a plain async
test.
"""

import asyncio
import functools
import selectors
from collections.abc import Awaitable, Callable
from typing import Any

T0 = 1_767_225_600.0  # unix seconds at loop time zero


class _JumpingSelector(selectors.DefaultSelector):  # type: ignore[valid-type,misc]
    """When nothing is ready, time jumps to the next timer instead of passing."""

    def __init__(self) -> None:
        super().__init__()
        self.now = 0.0
        self.threads = 0  # work in other threads takes real time, so then nothing jumps

    def select(self, timeout: float | None = None) -> list[Any]:
        if self.threads:
            return super().select(0.005 if timeout is None else min(timeout, 0.005))
        ready = super().select(0)
        if ready or timeout is None:
            if not ready and timeout is None:
                raise RuntimeError("the test waits for something that never happens")
            return ready
        self.now += max(0.0, timeout)
        return ready


class FastLoop(asyncio.SelectorEventLoop):
    def __init__(self) -> None:
        self._jumping = _JumpingSelector()
        super().__init__(self._jumping)
        self._clock_resolution = 1e-6

    def time(self) -> float:
        return self._jumping.now

    def run_in_executor(self, executor, func, *args):  # type: ignore[no-untyped-def]
        self._jumping.threads += 1
        future = super().run_in_executor(executor, func, *args)

        def done(_future: object) -> None:
            self._jumping.threads -= 1

        future.add_done_callback(done)
        return future

    async def shutdown_default_executor(self, timeout: float | None = None) -> None:  # noqa: ASYNC109
        if self._default_executor:
            self._default_executor.shutdown(wait=True)


def fast[**P](test: Callable[P, Awaitable[None]]) -> Callable[P, None]:
    @functools.wraps(test)
    def run(*args: P.args, **kwargs: P.kwargs) -> None:
        with asyncio.Runner(loop_factory=FastLoop) as runner:
            runner.run(asyncio.wait_for(test(*args, **kwargs), 7200))  # type: ignore[arg-type]

    return run


def now() -> float:
    """Unix seconds in made-up time. Give it as `clock` wherever time.time is the default."""
    return T0 + asyncio.get_running_loop().time()


def now_ms() -> int:
    return round(now() * 1000)


class FakeClock:
    """A clock and a sleep on the loop's own time."""

    def time(self) -> float:
        return now()

    async def sleep(self, seconds: float) -> None:
        await asyncio.sleep(max(0.0, seconds))


class FakeSound:
    """A SoundSink that only remembers."""

    def __init__(self) -> None:
        self.caller: list[bytes] = []
        self.agent: list[tuple[bytes, float]] = []

    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None:
        self.caller.append(pcm)

    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None:
        self.agent.append((pcm, started_at))


class FakeRoom:
    """The CallRoom of engine/base.py. `journal` holds everything that happened, in order.

    Share the journal with FakeEngine. "subscribe" and "publish" are the two steps that answer a call.
    """

    def __init__(self, *, created_at: float | None = None, journal: list[Any] | None = None) -> None:
        self.journal: list[Any] = [] if journal is None else journal
        self.sound: Any = FakeSound()
        self.on_key: Any = None  # the call sets it when keys count
        self.created = created_at
        self.connected = True
        self.other_agent = False
        self.caller: Any = None  # the Caller that wait_for_caller() gives
        self.header_names: list[str] = []
        self.delete_errors: list[Exception] = []  # one for each try; empty: it works
        self.remove_errors: list[Exception] = []
        self.transfer_domain = True  # the setting is there
        self.transfer_seconds = 5.0  # until the staff phone answers, or transfer_error comes
        self.transfer_error: Exception | None = None
        self._joined = asyncio.Event()
        self._gone = asyncio.Event()
        self._why = "left"
        self._picked_up = asyncio.Event()
        self.reason: str | None = None
        self.states: set[str] = set()

    # ---- the test's side ----

    def join(self, caller: Any) -> None:
        self.caller = caller
        self.states.add(caller.attributes.get("sip.callStatus", ""))
        self._joined.set()

    def pick_up(self) -> None:
        """The dialled phone is answered."""
        self.states.add("active")
        self._picked_up.set()

    def leave(self, reason: str | None = None) -> None:
        self.reason = reason
        self._gone.set()

    def lose_connection(self) -> None:
        """The service's own connection breaks. The caller may still be on the line."""
        self.connected = False
        self._why = "lost"
        self._gone.set()

    def count(self, step: str) -> int:
        return sum(
            1 for entry in self.journal if entry == step or (isinstance(entry, tuple) and entry[0] == step)
        )

    @property
    def answered(self) -> bool:
        return bool(self.count("subscribe") or self.count("publish"))

    # ---- CallRoom ----

    def is_connected(self) -> bool:
        return self.connected

    def other_agent_present(self) -> bool:
        return self.other_agent

    def created_at(self) -> float | None:
        return self.created

    async def wait_for_caller(self, kind: str) -> Any:
        await self._joined.wait()
        return self.caller

    async def wait_for_phone(self) -> Any:
        self.journal.append("wait_for_phone")
        await self._joined.wait()
        return self.caller

    async def phone_answered(self) -> None:
        await self._picked_up.wait()

    def phone_states(self) -> set[str]:
        return self.states

    def why_left(self) -> str | None:
        return self.reason

    async def caller_gone(self) -> str:
        await self._gone.wait()
        return self._why

    def subscribe_caller(self) -> None:
        self.journal.append("subscribe")

    async def delete(self) -> None:
        self.journal.append("delete")
        if self.delete_errors:
            raise self.delete_errors.pop(0)
        self._gone.set()

    async def remove_caller(self) -> None:
        self.journal.append("remove_caller")
        if self.remove_errors:
            raise self.remove_errors.pop(0)
        self._gone.set()

    def can_transfer(self) -> bool:
        return self.transfer_domain

    async def transfer_caller(self, number: str, ring_seconds: float) -> None:
        self.journal.append(("transfer", number, ring_seconds))
        await asyncio.sleep(self.transfer_seconds)
        if self.transfer_error:
            raise self.transfer_error

    async def sip_header_names(self) -> list[str]:
        self.journal.append("sip_header_names")
        return list(self.header_names)

    def shutdown(self) -> None:
        self.journal.append("shutdown")


class FakeEngine:
    """The Engine of engine/base.py. The test speaks through `events`, which start() stores."""

    name = "fake"

    def __init__(self, journal: list[Any] | None = None) -> None:
        self.journal: list[Any] = [] if journal is None else journal
        self.settings: Any = None
        self.events: Any = None
        self.prepare_error: Exception | None = None
        self.prepare_seconds = 0.0
        self.say_seconds = 1.0
        self.before_say = 0.0  # the model still speaks, and a line has to wait
        self.unheard: set[str] = set()  # keys of lines that do not play to the end
        self.stuck = False  # say() never returns
        self.line_seconds = 10.0  # of sound in every line of make_line()
        self.make_seconds = 0.5
        self.line_errors: dict[str, Exception] = {}  # by key: make_line() fails
        self.play_error: Exception | None = None
        self.tell_seconds = 0.0  # how long told() takes
        self.left_open = False  # a result was no success
        self.machine: Any = False  # what detect_machine() finds, or the error it raises
        self.machine_seconds = 0.0
        self.detections: list[str] = []  # what became of each

    async def prepare(self, call: Any) -> None:
        self.settings = call
        await asyncio.sleep(self.prepare_seconds)
        if self.prepare_error:
            raise self.prepare_error

    async def start(self, room: Any, events: Any) -> None:
        self.journal.append("publish")
        self.events = events

    async def say(self, line: Any, interruptible: bool, begun: Any = None) -> bool:
        self.journal.append(("say", line.key, line.text, interruptible))
        if begun:
            await asyncio.sleep(self.before_say)
            begun()
        if self.stuck:
            await asyncio.Event().wait()
        await asyncio.sleep(self.say_seconds)
        return line.key not in self.unheard

    async def make_line(self, line: Any, voice_name: str) -> float:
        self.journal.append(("make", line.key, line.text, line.language, voice_name))
        await asyncio.sleep(self.make_seconds)
        if error := self.line_errors.get(line.key):
            raise error
        return self.line_seconds

    async def play_line(self, room: Any, line: Any) -> None:
        self.journal.append("publish")
        self.journal.append(("play", line.key, line.text))
        if self.play_error:
            raise self.play_error
        if self.stuck:
            await asyncio.Event().wait()
        await asyncio.sleep(self.line_seconds)

    async def detect_machine(self) -> bool:
        self.detections.append("began")
        try:
            await asyncio.sleep(self.machine_seconds)
        except asyncio.CancelledError:
            self.detections.append("cancelled")
            raise
        if isinstance(self.machine, Exception):
            raise self.machine
        return self.machine

    async def told(self) -> bool:
        await asyncio.sleep(self.tell_seconds)
        self.journal.append("told")
        return not self.left_open

    def wrap_up(self) -> None:
        self.journal.append("wrap_up")

    def remove_actions(self, names: Any) -> None:
        self.journal.append(("remove_actions", sorted(names)))

    async def stop(self) -> None:
        self.journal.append("stop")
