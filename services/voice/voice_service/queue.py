"""Turns, events and totals of one call, on their way to the app (design 4.3 to 4.5).

Everything waits in memory and never on disk. Adding is instant, so a slow app never stops the
conversation. One task
sends turns and events, so they stay in order. Another sends the totals, so a stuck batch never stops the
heartbeat.
"""

import asyncio
import logging
import time
from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass

from .app_client import AppClient, AppError, NoReply, Refused, encode, retry_wait
from .quiet_logs import log_event

SEND_EVERY = 3.0
SEND_AT_TURNS = 20
MAX_BATCH = 50  # turns, and also events
MAX_BATCH_BYTES = 100_000
MAX_TURNS = 2_000  # numbers 0 to 1999
MAX_TURN_CHARACTERS = 2_000
MAX_BYTES = 5_000_000
HEARTBEAT_EVERY = 25.0
MAX_OFFSET_MS = 1_200_000
OPT_OUT = "opt_out"  # the caller wants no more calls: this event is never given up for the limit of events
_MAX_COUNT = 10_000
_MAX_AMOUNT = 10_000_000
_MAX_LATENCY_MS = 600_000


@dataclass
class Totals:
    """The whole call so far, never an addition. The queue counts the first three itself."""

    caller_turns: int = 0
    agent_turns: int = 0
    interruptions: int = 0
    first_reply_ms: int | None = None
    reply_p50_ms: int | None = None
    reply_p95_ms: int | None = None
    stop_p90_ms: int | None = None
    stt_seconds: int | None = None
    tts_characters: int | None = None
    llm_input_tokens: int | None = None
    llm_output_tokens: int | None = None

    def payload(self) -> dict[str, int | None]:
        def limit(name: str) -> int:
            if name.endswith("_ms"):
                return _MAX_LATENCY_MS
            return _MAX_COUNT if name in ("caller_turns", "agent_turns", "interruptions") else _MAX_AMOUNT

        return {
            name: None if value is None else min(max(0, round(value)), limit(name))
            for name, value in asdict(self).items()
        }


@dataclass(frozen=True)
class _Item:
    kind: str  # "turns" or "events"
    data: dict[str, object]
    size: int

    @property
    def seq(self) -> int | None:
        seq = self.data.get("seq")
        return seq if isinstance(seq, int) else None


def clean_text(text: str) -> str:
    """Without NUL and lone surrogates: the app refuses a whole batch for one of them."""
    return "".join(c for c in text if c != "\0" and not "\ud800" <= c <= "\udfff").strip()


class CallQueue:
    """add_turn(), add_event() and set_totals() during the call; start() after the grant; close() at the
    end."""

    def __init__(
        self,
        app: AppClient,
        *,
        started_at_ms: int,
        next_seq: int = 0,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._app = app
        self._zero_ms = started_at_ms
        self._next_seq = next_seq
        self._clock = clock
        self.totals = Totals()
        self._waiting: deque[_Item] = deque()
        self._sending: list[_Item] = []  # what the sender has in its hands
        self._turns: dict[int, _Item] = {}  # every turn of this agent, for missing_turns
        self._refused: set[int] = set()  # refused alone: never sent again
        self._bytes = 0
        self._full = False
        self._events_open = True
        self._stopped = False
        self._event_numbers: dict[str, int] = {}
        self._taken: set[str] = set()  # keys of the events that the app has
        self._wake = asyncio.Event()
        self._idle = asyncio.Event()
        self._idle.set()
        self._sender: asyncio.Task[None] | None = None
        self._heart: asyncio.Task[None] | None = None

    # ---- adding ----

    @property
    def last_seq(self) -> int:
        """The highest number given out, -1 for none. After a takeover it includes the first agent's turns."""
        return self._next_seq - 1

    def add_turn(
        self,
        speaker: str,
        text: str,
        *,
        started_at_ms: int | None = None,
        ended_at_ms: int | None = None,
        language: str | None = None,
        interrupted: bool = False,
    ) -> int:
        """A finished sentence of "caller" or "agent". Times are unix milliseconds. Gives how many numbers
        it took.

        The caller of this method keeps back what was said before the notice had finished (design 3.6).
        """
        text = clean_text(text)
        if not text or self._stopped or self._full:
            return 0
        start, end = self._offset(started_at_ms), self._offset(ended_at_ms)
        if start is not None and end is not None:
            end = max(start, end)
        parts = [text[i : i + MAX_TURN_CHARACTERS] for i in range(0, len(text), MAX_TURN_CHARACTERS)]
        added = 0
        for part in parts:
            data: dict[str, object] = {
                "seq": self._next_seq,
                "speaker": speaker,
                "content": part,
                "started_ms": start,
                "ended_ms": end,
                "language": language,
                "interrupted": interrupted,
            }
            item = self._item("turns", data)
            if self._next_seq >= MAX_TURNS or self._bytes + item.size > MAX_BYTES:
                self._full = True
                log_event("queue_full", level=logging.WARNING, count=len(self._turns))
                break
            self._turns[self._next_seq] = item
            self._bytes += item.size
            self._next_seq += 1
            self._add(item)
            added += 1
        if added:
            if speaker == "caller":
                self.totals.caller_turns += 1
            else:
                self.totals.agent_turns += 1
                self.totals.interruptions += interrupted
        if sum(1 for item in self._waiting if item.kind == "turns") >= SEND_AT_TURNS:
            self._wake.set()
        return added

    def answered(self, at_ms: int) -> None:
        """The call was answered at this moment. Sent at once; the heartbeat starts."""
        self._event("answered", "answered", None, None, at_ms)
        self._wake.set()
        if self._heart is None and not self._stopped:
            self._heart = asyncio.create_task(self._beat())

    def add_event(self, kind: str, code: str | None = None, value_ms: int | None = None) -> str:
        """Of kind "ai_retry" (code stt, llm or tts), "backup_used" or OPT_OUT (code voice or key). Gives its
        key, for took()."""
        number = self._event_numbers[kind] = self._event_numbers.get(kind, 0) + 1
        key = f"{kind}:{number}"
        self._event(key, kind, code, value_ms, round(self._clock() * 1000))
        return key

    def took(self, key: str) -> bool:
        """The app has this event. flush() cannot tell: it is also True when an item was refused."""
        return key in self._taken

    def set_totals(self, **values: int | None) -> None:
        """New whole totals, by the names of Totals."""
        for name, value in values.items():
            if name not in Totals.__dataclass_fields__:
                raise AttributeError(name)
            setattr(self.totals, name, value)

    def _event(self, key: str, kind: str, code: str | None, value_ms: int | None, at_ms: int) -> None:
        if (self._events_open or kind == OPT_OUT) and not self._stopped:
            data: dict[str, object] = {
                "key": key,
                "kind": kind,
                "code": code,
                "value_ms": value_ms,
                "at_ms": at_ms,
            }
            self._add(self._item("events", data))
        elif kind == OPT_OUT:
            self._wish_lost()

    def _offset(self, at_ms: int | None) -> int | None:
        return None if at_ms is None else min(max(0, round(at_ms) - self._zero_ms), MAX_OFFSET_MS)

    @staticmethod
    def _item(kind: str, data: dict[str, object]) -> _Item:
        return _Item(kind, data, len(encode(data)) + 1)

    def _add(self, item: _Item) -> None:
        self._waiting.append(item)
        self._idle.clear()

    # ---- sending ----

    def start(self) -> None:
        if self._sender is None and not self._stopped:
            self._sender = asyncio.create_task(self._send_loop())

    async def flush(self, seconds: float) -> bool:
        """Sends what waits now, for at most this long. True when nothing is left."""
        self.start()
        self._wake.set()
        try:
            async with asyncio.timeout(max(0.0, seconds)):
                await self._idle.wait()
        except TimeoutError:
            return False
        return not self._stopped

    async def resend(self, missing: Iterable[tuple[int, int]], seconds: float) -> bool:
        """Sends the turns the app named, except those of another agent and those it refused."""
        waiting = {item.seq for item in (*self._sending, *self._waiting)}
        for first, last in missing:
            for seq in range(max(first, 0), min(last, self.last_seq) + 1):
                if seq in self._turns and seq not in self._refused and seq not in waiting:
                    self._add(self._turns[seq])
        return await self.flush(seconds)

    def stop_heartbeat(self) -> None:
        if self._heart:
            self._heart.cancel()

    def drop(self) -> None:
        """Forgets everything and sends nothing more: the call was erased, or another agent has it."""
        self._stopped = True
        self._look_for_a_lost_wish((*self._sending, *self._waiting))
        self._waiting.clear()
        self._sending = []
        self._turns.clear()
        self._idle.set()
        for task in (self._sender, self._heart):
            if task and task is not asyncio.current_task():
                task.cancel()

    def _look_for_a_lost_wish(self, given_up: Iterable[_Item]) -> None:
        if any(item.data.get("kind") == OPT_OUT and item.data["key"] not in self._taken for item in given_up):
            self._wish_lost()

    @staticmethod
    def _wish_lost() -> None:
        """Nothing else is left of the wish: staff find the call by `call` in this line and add the number."""
        log_event("opt_out_lost", level=logging.ERROR)

    async def close(self) -> None:
        self.drop()
        await asyncio.gather(*(task for task in (self._sender, self._heart) if task), return_exceptions=True)

    async def _send_loop(self) -> None:
        while not self._stopped:
            if not self._waiting:
                self._idle.set()
            try:
                async with asyncio.timeout(SEND_EVERY):
                    await self._wake.wait()
            except TimeoutError:
                pass
            self._wake.clear()
            while self._waiting and not self._stopped:
                self._sending = self._next_batch()
                await self._send(self._sending)
                self._sending = []

    def _next_batch(self) -> list[_Item]:
        batch: list[_Item] = []
        counts = {"turns": 0, "events": 0}
        size = len(encode({"turns": [], "events": []}))
        while self._waiting:
            item = self._waiting[0]
            if batch and (counts[item.kind] == MAX_BATCH or size + item.size > MAX_BATCH_BYTES):
                break
            batch.append(self._waiting.popleft())
            counts[item.kind] += 1
            size += item.size
        return batch

    async def _send(self, batch: list[_Item]) -> None:
        """Until the app has this batch or says no. Nothing later is sent before that, so the order stays."""
        failures = 0
        while batch and not self._stopped:
            body = encode(
                {kind: [item.data for item in batch if item.kind == kind] for kind in ("turns", "events")}
            )
            try:
                await self._app.post("turns", body)
                self._taken.update(str(item.data["key"]) for item in batch if item.kind == "events")
                return
            except NoReply as error:
                wait = retry_wait(failures, error)
                if failures == 0:
                    log_event("post_failed", level=logging.WARNING, status=error.code)
                failures += 1
                await asyncio.sleep(wait)
            except Refused as error:
                if self._app.dead:
                    self._token_dead()
                    return
                if error.status in (413, 422):
                    if len(batch) > 1:
                        half = len(batch) // 2
                        await self._send(batch[:half])
                        await self._send(batch[half:])
                        return
                    self._refused.update(item.seq for item in batch if item.seq is not None)
                    log_event("item_dropped", level=logging.WARNING, count=1, status=error.status)
                    self._look_for_a_lost_wish(batch)
                elif error.code == "call_limit":
                    # Only a post without turns gets this, so no turn is lost (contract, section 6, turns).
                    self._events_open = False
                    self._waiting = deque(
                        item for item in self._waiting if item.kind == "turns" or item.data["kind"] == OPT_OUT
                    )
                    log_event("event_limit", level=logging.WARNING, count=len(batch))
                    wishes = [item for item in batch if item.data.get("kind") == OPT_OUT]
                    if wishes and len(batch) > 1:
                        await self._send(wishes)  # once more alone
                    else:
                        self._look_for_a_lost_wish(batch)
                else:
                    log_event("batch_dropped", level=logging.ERROR, count=len(batch), status=error.code)
                    self._look_for_a_lost_wish(batch)
                return

    async def _beat(self) -> None:
        """The totals now and every 25 s, also when nothing changed: it keeps the place of a live call."""
        failures = 0
        loop = asyncio.get_running_loop()
        while not self._stopped:
            began, wait = loop.time(), HEARTBEAT_EVERY
            try:
                await self._app.post("metrics", encode(self.totals.payload()), 5.0)
                failures = 0
            except NoReply as error:
                wait = retry_wait(failures, error)
                failures += 1
            except AppError as error:
                if self._app.dead:
                    self._token_dead()
                    return
                log_event("totals_refused", level=logging.ERROR, status=error.code)
            await asyncio.sleep(max(1.0, began + wait - loop.time()))

    async def send_totals(self, seconds: float) -> None:
        """The last totals, once after the call."""
        try:
            await self._app.post_until(
                asyncio.get_running_loop().time() + seconds, "metrics", self.totals.payload()
            )
        except AppError as error:
            log_event("totals_refused", level=logging.WARNING, status=error.code)

    def _token_dead(self) -> None:
        log_event(self._app.dead or "token_dead", level=logging.WARNING)
        self.drop()
