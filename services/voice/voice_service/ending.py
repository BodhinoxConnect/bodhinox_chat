"""Ending a call (design 3.16): the end_call rule, and cutting the line for every reason.

LiveKit's own delete_room() hides its errors, and LiveKit never closes a room while the caller is in it. So
the
room API is called directly, and the result is believed only when it says so.
"""

import asyncio
import logging
from collections.abc import Awaitable, Callable

from .engine.base import CallRoom, RoomNotFound
from .quiet_logs import log_event

DELETE_TRIES = 3
TRY_SECONDS = 2.0
FIRST_RETRY = 2.0  # a phone may still ring in the room, or a caller hears silence
RETRY_EVERY = 15.0
END_CALL_GRACE = 1.5  # the caller's words this long after the goodbye still cancel the end


async def hang_up(room: CallRoom) -> bool:
    """DeleteRoom, three tries of 2 s; then RemoveParticipant for the caller. True when the line is cut."""
    for _ in range(DELETE_TRIES):
        try:
            async with asyncio.timeout(TRY_SECONDS):
                await room.delete()
            return True
        except RoomNotFound:
            return True
        except Exception:  # noqa: S112 - the text of a provider error can hold the room name
            continue
    try:
        async with asyncio.timeout(TRY_SECONDS):
            await room.remove_caller()
        return True
    except RoomNotFound:
        return True
    except Exception:
        return False


async def end_room(room: CallRoom) -> bool:
    """Cuts the line and ends the job. shutdown() is called every time: only then does saving start."""
    try:
        done = await hang_up(room)
        if not done:
            log_event("hangup_failed", level=logging.ERROR)
        return done
    finally:
        room.shutdown()


async def keep_hanging_up(room: CallRoom) -> None:
    """After a failed end: both steps again after 2 s and then every 15 s, while saving runs. The caller of
    this cancels it."""
    wait = FIRST_RETRY
    while True:
        await asyncio.sleep(wait)
        if await hang_up(room):
            log_event("hangup_done")
            return
        wait = RETRY_EVERY


class EndCallRule:
    """The model decides that the call ends; code speaks the words, and the caller can still stop it."""

    def __init__(self) -> None:
        self._allowed = False
        self._running = False
        self._caller_spoke = asyncio.Event()

    def caller_turn_stored(self) -> None:
        """Before the caller's first stored turn the tool is ignored."""
        self._allowed = True

    def caller_speaks(self) -> None:
        self._caller_spoke.set()

    async def run(self, say_goodbye: Callable[[], Awaitable[bool]]) -> bool:
        """True: end the room. False: ignored, or the caller spoke during the goodbye or just after it."""
        if not self._allowed or self._running:
            return False
        self._running = True
        self._caller_spoke.clear()
        try:
            if not await say_goodbye() or self._caller_spoke.is_set():
                return False
            try:
                async with asyncio.timeout(END_CALL_GRACE):
                    await self._caller_spoke.wait()
            except TimeoutError:
                return True
            return False
        finally:
            self._running = False
