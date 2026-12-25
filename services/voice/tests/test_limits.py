"""Silence and the time limit, with a made-up clock (design 3.12, 3.13, 3.1)."""

import asyncio

import pytest
from fakes import T0, fast, now

from voice_service.limits import SilenceRule, TimeLimit, percentile, ring_start


def loop_time() -> float:
    return asyncio.get_running_loop().time()


@fast
async def test_two_prompts_and_then_goodbye_each_after_a_whole_quiet_period():
    rule = SilenceRule(6.0)
    assert await rule.next() == "prompt" and loop_time() == 6
    assert await rule.next() == "prompt" and loop_time() == 12
    assert await rule.next() == "goodbye" and loop_time() == 18


@fast
async def test_any_speech_of_the_caller_sets_the_count_back():
    rule = SilenceRule(6.0)
    assert await rule.next() == "prompt"
    assert await rule.next() == "prompt"
    asyncio.get_running_loop().call_later(3, rule.caller_spoke)
    assert await rule.next() == "prompt" and loop_time() == 21, (
        "a new quiet period after the speech, count at zero"
    )
    assert await rule.next() == "prompt"
    assert await rule.next() == "goodbye"


@fast
async def test_the_clock_runs_only_when_nobody_speaks_and_no_reply_is_made():
    rule = SilenceRule(6.0)
    loop = asyncio.get_running_loop()
    rule.busy("caller", True)
    loop.call_later(10, rule.busy, "caller", False)
    loop.call_later(10, rule.busy, "reply", True)
    loop.call_later(14, rule.busy, "agent", True)
    loop.call_later(15, rule.busy, "reply", False)
    loop.call_later(20, rule.busy, "agent", False)
    assert await rule.next() == "prompt"
    assert loop_time() == 26, "6 s after the last of them stopped"


@fast
async def test_sound_inside_a_quiet_period_starts_it_again():
    rule = SilenceRule(6.0)
    loop = asyncio.get_running_loop()
    loop.call_later(5, rule.busy, "agent", True)
    loop.call_later(5.5, rule.busy, "agent", False)
    assert await rule.next() == "prompt" and loop_time() == 11.5


@fast
async def test_the_time_limit_counts_from_the_answer():
    limit = TimeLimit(now() - 10, 60, now)
    assert limit.seconds_left() == 50
    await limit.wait(20)
    assert loop_time() == 30
    await limit.wait(8)
    assert loop_time() == 42
    await limit.wait()
    assert loop_time() == 50
    await limit.wait(8)  # a moment that has passed returns at once
    assert loop_time() == 50 and limit.seconds_left() == 0


@fast
async def test_a_limit_that_is_over_already_does_not_wait():
    limit = TimeLimit(now() - 400, 300, now)
    await limit.wait(20)
    await limit.wait()
    assert loop_time() == 0 and limit.seconds_left() == -100


@pytest.mark.parametrize(
    "created_ago, counted_from",
    [(0.0, 0.0), (3.0, 3.0), (60.0, 60.0), (60.1, 0.0), (-0.1, 0.0), (3600.0, 0.0), (None, 0.0)],
)
def test_where_the_17_seconds_count_from(created_ago, counted_from):
    created = None if created_ago is None else T0 - created_ago
    assert ring_start(created, T0) == pytest.approx(T0 - counted_from)


def test_percentiles_by_nearest_rank():
    assert percentile((), 0.5) is None
    assert percentile((700,), 0.95) == 700
    assert percentile((900, 700, 800, 2000), 0.5) == 800
    assert percentile(tuple(range(1, 101)), 0.9) == 90
    assert percentile(tuple(range(1, 101)), 0.95) == 95
    assert percentile((1, 2), 0.9) == 2
