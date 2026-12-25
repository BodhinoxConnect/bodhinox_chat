"""Saving after the call (design 5.2 and 6): finish, what is missing, the recording, finish again.

The upload address works like a password: it is never in a log line or an error.
"""

import asyncio
import logging
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import aiohttp
from yarl import URL

from .app_client import AppClient, AppError, Refused, retry_wait
from .queue import CallQueue
from .quiet_logs import log_event
from .recorder import Recording

SAVE_SECONDS = 400.0  # under session_end_timeout, so saving stops before LiveKit stops it
WINDOW_SECONDS = 300.0  # how long the app takes records after the first finish
LAST_FINISH_SECONDS = 30.0  # kept free for the second finish
RESEND_SECONDS = 60.0  # for the turns before the upload; what is left then goes after it
PUT_TRIES = 3
PUT_SECONDS = 60.0


@dataclass(frozen=True)
class CallEnd:
    """How a call ended: design 3.5 and 4.6. An answered call always has both the answer time and the
    duration."""

    outcome: Literal["ended", "not_answered", "failed"]
    ended_by: Literal["caller", "agent", "limit", "service"]
    reason: str
    ended_at_ms: int
    engine: str
    answered_at_ms: int | None = None
    duration_seconds: int | None = None


class Put(Protocol):
    """One PUT. Gives the HTTP status."""

    async def __call__(self, url: str, headers: Mapping[str, str], data: bytes, limit: float) -> int: ...


async def http_put(url: str, headers: Mapping[str, str], data: bytes, limit: float) -> int:
    async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar()) as session:
        # encoded=True: the address is signed as it is and must not be written in another way.
        async with session.put(
            URL(url, encoded=True),
            headers=headers,
            data=data,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(limit),
        ) as reply:
            return reply.status


async def save_call(
    app: AppClient,
    queue: CallQueue,
    end: CallEnd,
    recording: Recording | None,
    *,
    seconds: float = SAVE_SECONDS,
    put: Put = http_put,
    clock: Callable[[], float] = time.time,
) -> None:
    """Everything after the call. Never raises and always ends within `seconds`. The queue is closed at the
    end."""
    try:
        async with asyncio.timeout(seconds):
            await _save(app, queue, end, recording, seconds, put, clock)
    except TimeoutError:
        log_event("saving_stopped", level=logging.ERROR, seconds=seconds)
    except AppError as error:
        # A dead token has its own line already.
        if not app.dead:
            log_event("finish_failed", level=logging.ERROR, status=error.code)
    finally:
        await queue.close()


async def _save(
    app: AppClient,
    queue: CallQueue,
    end: CallEnd,
    recording: Recording | None,
    seconds: float,
    put: Put,
    clock: Callable[[], float],
) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + seconds - 1
    queue.stop_heartbeat()

    def payload(state: str) -> dict[str, Any]:
        return {
            "outcome": end.outcome,
            "ended_by": end.ended_by,
            "reason": end.reason,
            "answered_at_ms": end.answered_at_ms,
            "ended_at_ms": end.ended_at_ms,
            "duration_seconds": None
            if end.duration_seconds is None
            else min(max(0, end.duration_seconds), 1200),
            "last_seq": queue.last_seq,
            "recording": state,
            "engine": end.engine,
        }

    result = await app.finish(payload("pending" if recording else "none"), deadline)
    deadline = min(deadline, loop.time() + WINDOW_SECONDS)
    # Waiting turns and events first, then those the app names. A recording gets its own time: turns that
    # cannot be sent must not cost it.
    left = deadline - LAST_FINISH_SECONDS - loop.time()
    await queue.resend(result.missing_turns, min(left, RESEND_SECONDS) if recording else left)
    if end.answered_at_ms is not None:
        await queue.send_totals(5.0)
    if app.dead or recording is None:
        return
    state = await _upload(app, recording, deadline - LAST_FINISH_SECONDS, put, clock)
    result = await app.finish(payload(state), deadline)
    await queue.resend(result.missing_turns, deadline - loop.time())


async def _upload(
    app: AppClient, recording: Recording, deadline: float, put: Put, clock: Callable[[], float]
) -> Literal["uploaded", "failed", "none"]:
    loop = asyncio.get_running_loop()
    declared = {
        "content_type": recording.content_type,
        "bytes": len(recording.data),
        "sha256": recording.sha256,
    }
    address: dict[str, Any] | None = None
    status = 0
    for number in range(PUT_TRIES):
        if number:
            await asyncio.sleep(retry_wait(number - 1, AppError("")))
        if address is None or address.get("expires_at_ms", 0) <= (clock() + 5) * 1000:
            try:
                address = await app.post_until(deadline, "recording-url", declared)
            except Refused as error:
                if error.code in ("recording_off", "recording_done"):
                    return "none" if error.code == "recording_off" else "uploaded"
                if app.dead:
                    raise
                status = error.status or 0
                break
            except AppError as error:
                status = error.status or 0
                break
        left = deadline - loop.time()
        if left <= 0:
            break
        try:
            status = await put(
                str(address["upload_url"]), address["headers"], recording.data, min(PUT_SECONDS, left)
            )
        except (aiohttp.ClientError, OSError, TimeoutError, ValueError, KeyError, TypeError):
            status = 0  # nothing of the error is kept: it can hold the address
            continue
        # 412: an earlier try arrived and only its reply was lost.
        if 200 <= status < 300 or status == 412:
            return "uploaded"
        if 400 <= status < 500:
            address = None
    log_event("recording_not_uploaded", level=logging.ERROR, status=status)
    return "failed"
