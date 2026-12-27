"""Silence and the time limit (design 3.12 and 3.13), and the time budget while the phone rings (3.1).

Both rules only wait and tell; call.py speaks and ends. Neither depends on the engine, so a stuck engine
cannot
make a call longer.
"""

import asyncio
import math
from collections.abc import Callable
from typing import Literal

RING_LIMIT = 17.0  # phone calls: from the moment LiveKit made the room to the answer
RINGING_TIMED_OUT = 19.0  # a caller who leaves this late was cut off by LiveKit's own ringing time
ROOM_AGE_MAX = 60.0  # an older creation time is not believed
FIND_CALLER_SECONDS = 5.0
ENGINE_SECONDS = 4.0
BROWSER_JOIN_SECONDS = 20.0  # from the reply to `claim`
# A call the app wants made (ca3-c). The app closes one that is not answered in 180 s, so none may grow.
READY_SECONDS = 10.0  # for posting `ready`, all tries together
PHONE_JOIN_SECONDS = 30.0  # from the 200 to `ready`, or the end of its last try
PHONE_ANSWER_SECONDS = 60.0  # from the moment the phone joined
MACHINE_SECONDS = 25.0  # from the answer; who is not surely a machine by then is a person

WRAP_UP_BEFORE = 20.0
GOODBYE_BEFORE = 8.0
SILENCE_PROMPTS = 2  # then a polite end


def ring_start(created_at: float | None, joined_at: float) -> float:
    """Where the 17 s count from: the room's creation, or our join when that time cannot be believed."""
    if created_at is None or created_at > joined_at or joined_at - created_at > ROOM_AGE_MAX:
        return joined_at
    return created_at


class TimeLimit:
    """Counted from the answer, so the opener and the greeting are included."""

    def __init__(self, answered_at: float, max_seconds: float, clock: Callable[[], float]) -> None:
        self._ends_at = answered_at + max_seconds
        self._clock = clock

    def seconds_left(self) -> float:
        return self._ends_at - self._clock()

    async def wait(self, before: float = 0.0) -> None:
        """Returns `before` seconds ahead of the limit, or at once when that moment has passed."""
        while (left := self.seconds_left() - before) > 0:  # noqa: ASYNC110 - a deadline, not a poll
            await asyncio.sleep(left)


class SilenceRule:
    """The clock runs only when nobody speaks and no reply is being made. Caller speech resets the count."""

    def __init__(self, seconds: float, prompts: int = SILENCE_PROMPTS) -> None:
        self._seconds = seconds
        self._prompts = prompts
        self._asked = 0
        self._busy: set[str] = set()
        self._changed = asyncio.Event()

    def busy(self, what: str, on: bool) -> None:
        """`what` names who is busy: caller or agent speaking, a reply being made, a fixed line."""
        if on:
            self._busy.add(what)
        else:
            self._busy.discard(what)
        self._changed.set()

    def caller_spoke(self) -> None:
        self._asked = 0
        self._changed.set()

    async def next(self) -> Literal["prompt", "goodbye"]:
        """Waits for the next whole quiet period. After the prompts are used up it says "goodbye"."""
        while True:
            while self._busy:
                self._changed.clear()
                await self._changed.wait()
            self._changed.clear()
            try:
                async with asyncio.timeout(self._seconds):
                    await self._changed.wait()
            except TimeoutError:
                if self._asked >= self._prompts:
                    return "goodbye"
                self._asked += 1
                return "prompt"


def percentile(values: tuple[int, ...], share: float) -> int | None:
    """The value below which `share` of the values lie (nearest rank). None without values."""
    if not values:
        return None
    ordered = sorted(values)
    rank = math.ceil(share * len(ordered) - 1e-9)
    return ordered[min(len(ordered), max(1, rank)) - 1]
