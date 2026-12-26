import asyncio

import pytest
from fakes import fast, now, now_ms
from fakes_app import NO_CONNECTION, NO_REPLY, TOKEN, Say, refuse

from voice_service import queue as module
from voice_service.queue import CallQueue, clean_text


async def rig(app, **more) -> CallQueue:
    client = app.client()
    client._token = TOKEN
    queue = CallQueue(client, started_at_ms=now_ms(), clock=now, **more)
    queue.start()
    return queue


@fast
async def test_a_batch_every_3_seconds_with_all_fields(app):
    queue = await rig(app)
    start = now_ms()
    await asyncio.sleep(0.5)
    queue.add_turn("agent", "Hello", started_at_ms=start + 100, ended_at_ms=start + 400, language="en-IN")
    queue.add_turn("caller", "నమస్కారం", started_at_ms=start - 50, ended_at_ms=start - 60, interrupted=False)
    await asyncio.sleep(3)
    assert app.turns == {
        0: {
            "seq": 0,
            "speaker": "agent",
            "content": "Hello",
            "started_ms": 100,
            "ended_ms": 400,
            "language": "en-IN",
            "interrupted": False,
        },
        1: {
            "seq": 1,
            "speaker": "caller",
            "content": "నమస్కారం",
            "started_ms": 0,
            "ended_ms": 0,
            "language": None,
            "interrupted": False,
        },
    }
    assert len(app.requests) == 1 and app.problems == []
    await asyncio.sleep(30)
    assert len(app.requests) == 1  # nothing to send, nothing sent
    await queue.close()


@fast
async def test_20_turns_go_at_once(app):
    queue = await rig(app)
    await asyncio.sleep(0.1)
    for n in range(20):
        queue.add_turn("caller", f"turn {n}")
    await asyncio.sleep(0.01)
    assert len(app.turns) == 20
    await queue.close()


@fast
async def test_answered_is_sent_at_once_and_starts_the_heartbeat(app):
    queue = await rig(app)
    await asyncio.sleep(10)
    assert app.metrics == []
    queue.answered(now_ms())
    await asyncio.sleep(0.01)
    assert [(e["key"], e["kind"], e["at_ms"]) for e in app.events.values()] == [
        ("answered", "answered", now_ms() - 10)
    ]
    assert len(app.metrics) == 1
    await queue.close()


@fast
async def test_other_events_have_numbered_keys(app):
    queue = await rig(app)
    queue.add_event("ai_retry", "stt")
    queue.add_event("backup_used")
    queue.add_event("ai_retry", "tts")
    assert await queue.flush(5)
    assert [(k, e["code"]) for k, e in app.events.items()] == [
        ("ai_retry:1", "stt"),
        ("backup_used:1", None),
        ("ai_retry:2", "tts"),
    ]
    await queue.close()


@fast
async def test_a_silent_call_posts_at_least_every_30_seconds(app):
    queue = await rig(app)
    queue.answered(now_ms())
    await asyncio.sleep(900)
    times = app.times("metrics")
    assert max(b - a for a, b in zip(times, times[1:], strict=False)) <= 30
    await queue.close()


@fast
async def test_the_heartbeat_goes_on_while_turns_are_stuck(app):
    queue = await rig(app)
    queue.answered(now_ms())
    app.always["turns"] = NO_REPLY
    for _ in range(100):
        queue.add_turn("caller", "words")
        await asyncio.sleep(3)
    times = app.times("metrics")
    assert len(times) >= 12 and max(b - a for a, b in zip(times, times[1:], strict=False)) <= 30
    await queue.close()


@fast
async def test_the_heartbeat_comes_back_after_a_failure(app):
    queue = await rig(app)
    app.next["metrics"] = [NO_CONNECTION, NO_REPLY, refuse(503, "busy")]
    queue.answered(now_ms())
    await asyncio.sleep(25)
    assert len(app.metrics) >= 1
    await queue.close()


@fast
async def test_totals_are_whole_and_within_the_limits(app):
    queue = await rig(app)
    queue.add_turn("caller", "one")
    queue.add_turn("agent", "two", interrupted=True)
    queue.add_turn("agent", "three")
    queue.set_totals(first_reply_ms=900, stt_seconds=12, llm_input_tokens=99_000_000, stop_p90_ms=-4)
    queue.answered(now_ms())
    await asyncio.sleep(0.01)
    first = app.metrics[0]
    assert (first["caller_turns"], first["agent_turns"], first["interruptions"]) == (1, 2, 1)
    assert (
        first["first_reply_ms"],
        first["stt_seconds"],
        first["llm_input_tokens"],
        first["stop_p90_ms"],
    ) == (900, 12, 10_000_000, 0)
    await queue.send_totals(5)
    assert app.metrics[1] == first
    assert app.problems == []
    with pytest.raises(AttributeError):
        queue.set_totals(cost=1)
    await queue.close()


@fast
async def test_app_away_for_4_minutes_loses_nothing_and_keeps_the_order(app):
    queue = await rig(app)
    app.always["turns"] = NO_CONNECTION
    for n in range(120):
        queue.add_turn("caller", f"turn {n}")
        await asyncio.sleep(2)
    assert app.turns == {}
    del app.always["turns"]
    assert await queue.flush(60)
    assert app.spoken() == [f"turn {n}" for n in range(120)]
    sent = [turn["seq"] for body in app.bodies("turns") for turn in body["turns"]]
    assert sent == list(range(120))
    await queue.close()


@fast
async def test_retry_times_and_retry_after(app):
    queue = await rig(app)
    app.next["turns"] = [refuse(503, "busy")] * 5 + [refuse(429, "rate_limited", "40")]
    queue.answered(now_ms())
    await asyncio.sleep(120)
    start = app.times("turns")[0]
    assert [round(t - start) for t in app.times("turns")] == [0, 1, 3, 7, 15, 30, 70]
    await queue.close()


@fast
async def test_a_lost_reply_does_no_harm(app):
    queue = await rig(app)
    app.next["turns"] = [NO_REPLY]
    queue.add_turn("caller", "once")
    assert await queue.flush(30)
    assert app.spoken() == ["once"] and len(app.bodies("turns")) == 2
    await queue.close()


@fast
async def test_telugu_batches_stay_under_100_kb_and_have_no_gaps(app):
    queue = await rig(app)
    for _ in range(60):
        queue.add_turn("caller", "అ" * 2000)
    assert await queue.flush(30)
    sizes = [len(request.raw) for request in app.requests]
    assert max(sizes) <= module.MAX_BATCH_BYTES and len(sizes) == 4
    assert sorted(app.turns) == list(range(60))
    assert app.problems == []
    await queue.close()


@fast
async def test_at_most_50_turns_and_50_events_in_a_batch(app):
    queue = await rig(app)
    for n in range(120):
        queue.add_turn("caller", f"{n}")
        queue.add_event("ai_retry", "llm")
    assert await queue.flush(30)
    assert len(app.turns) == 120 and len(app.events) == 120
    assert app.problems == []
    await queue.close()


@fast
async def test_413_splits_the_batch(app):
    queue = await rig(app)
    app.next["turns"] = [refuse(413, "too_large")]
    for n in range(10):
        queue.add_turn("caller", f"{n}")
    assert await queue.flush(5)
    assert [len(body["turns"]) for body in app.bodies("turns")] == [10, 5, 5]
    assert len(app.turns) == 10
    await queue.close()


@fast
async def test_one_refused_turn_among_50_costs_only_itself(app, caplog):
    queue = await rig(app)
    app.refuse_turn = lambda turn: "marked" in turn["content"]
    for n in range(50):
        queue.add_turn("caller", "marked words" if n == 17 else f"{n}")
    assert await queue.flush(5)
    assert sorted(app.turns) == [n for n in range(50) if n != 17]
    assert "item_dropped" in caplog.text and "marked" not in caplog.text
    before = len(app.requests)
    assert await queue.resend([(17, 17)], 5)
    assert len(app.requests) == before
    await queue.close()


def test_text_the_app_would_refuse_is_cleaned():
    assert clean_text(" a\0b\ud800c\udfff ") == "abc"
    assert clean_text("नमस्ते 😀") == "नमस्ते 😀"


@fast
async def test_empty_turns_get_no_number_and_long_ones_get_two(app):
    queue = await rig(app)
    assert queue.last_seq == -1
    assert queue.add_turn("caller", " \0\ud800 ") == 0
    assert queue.add_turn("agent", "a" * 2001) == 2
    assert queue.last_seq == 1
    await queue.flush(5)
    assert [len(text) for text in app.spoken()] == [2000, 1]
    assert app.problems == []
    await queue.close()


@fast
async def test_after_a_takeover_numbers_go_on(app):
    queue = await rig(app, next_seq=8)
    assert queue.last_seq == 7
    queue.add_turn("agent", "again")
    await queue.resend([(0, 3), (8, 2_000)], 5)
    assert list(app.turns) == [8]
    await queue.close()


@fast
async def test_missing_turns_are_sent_again(app):
    queue = await rig(app)
    for n in range(6):
        queue.add_turn("caller", f"{n}")
    await queue.flush(5)
    for seq in (1, 2, 5):
        del app.turns[seq]
    assert await queue.resend([(1, 2), (5, 5)], 5)
    assert sorted(app.turns) == list(range(6))
    await queue.close()


@fast
async def test_the_limits_stop_new_turns_only(app, monkeypatch, caplog):
    queue = await rig(app, next_seq=1998)
    assert [queue.add_turn("caller", "x") for _ in range(4)] == [1, 1, 0, 0]
    assert caplog.text.count("queue_full") == 1
    queue.add_event("backup_used")
    await queue.flush(5)
    assert sorted(app.turns) == [1998, 1999] and len(app.events) == 1
    assert app.problems == []
    await queue.close()
    monkeypatch.setattr(module, "MAX_BYTES", 1000)
    small = await rig(app)
    assert small.add_turn("caller", "x" * 700) == 1
    assert small.add_turn("caller", "x" * 700) == 0
    await small.close()


@fast
async def test_call_limit_stops_events_and_keeps_turns_and_totals(app):
    queue = await rig(app)
    app.next["turns"] = [refuse(409, "call_limit")]
    queue.answered(now_ms())
    await asyncio.sleep(4)
    queue.add_event("ai_retry", "llm")
    queue.add_turn("caller", "still here")
    await asyncio.sleep(30)
    assert app.events == {} and app.spoken() == ["still here"]
    assert len(app.metrics) == 2
    await queue.close()


@fast
async def test_took_is_true_only_for_an_event_that_the_app_accepted(app):
    queue = await rig(app)
    app.next["turns"] = [refuse(422, "invalid")]
    refused = queue.add_event("opt_out", "voice")
    assert await queue.flush(5) and not queue.took(refused), "flush() alone does not mean that it arrived"
    accepted = queue.add_event("opt_out", "voice")
    assert not queue.took(accepted)
    assert await queue.flush(5) and queue.took(accepted)
    await queue.close()


@pytest.mark.parametrize("status, code", [(400, "bad_request"), (422, "invalid"), (409, "call_limit")])
def test_a_wish_that_the_app_refuses_is_an_error_of_its_own(app, caplog, status, code):
    @fast
    async def run():
        queue = await rig(app)
        app.always["turns"] = refuse(status, code)
        queue.add_event("ai_retry", "llm")
        await queue.flush(5)
        assert "opt_out_lost" not in caplog.text, "only for the wish"
        queue.add_event("opt_out", "voice")
        await queue.flush(5)
        await queue.close()

    run()
    lost = [record for record in caplog.records if "code=opt_out_lost" in record.getMessage()]
    assert [record.levelname for record in lost] == ["ERROR"]


def test_a_wish_that_was_never_sent_is_lost_but_one_that_arrived_is_not(app, caplog):
    @fast
    async def run():
        queue = await rig(app)
        queue.add_event("opt_out", "voice")
        await queue.flush(5)
        await queue.close()
        assert "opt_out_lost" not in caplog.text
        queue = await rig(app)
        app.always["turns"] = NO_CONNECTION
        queue.add_event("opt_out", "voice")
        await queue.flush(5)
        await queue.close()
        assert caplog.text.count("opt_out_lost") == 1
        queue.add_event("opt_out", "voice")
        assert caplog.text.count("opt_out_lost") == 2

    run()


def test_a_wish_that_arrived_with_half_a_batch_is_not_lost(app, caplog):
    @fast
    async def run():
        queue = await rig(app)
        app.next["turns"] = [refuse(422, "invalid"), Say(200, {})]
        app.always["turns"] = NO_CONNECTION  # for the other half
        wish = queue.add_event("opt_out", "voice")
        queue.add_event("ai_retry", "llm")
        assert not await queue.flush(5) and queue.took(wish)
        await queue.close()

    run()
    assert "opt_out_lost" not in caplog.text


@fast
async def test_a_wish_in_the_refused_batch_is_sent_once_more_alone(app):
    queue = await rig(app)
    app.next["turns"] = [refuse(409, "call_limit")]
    queue.add_event("ai_retry", "llm")
    wish = queue.add_event("opt_out", "voice")
    await queue.flush(5)
    assert list(app.events) == [wish] and queue.took(wish)
    assert len(app.bodies("turns")) == 2
    await queue.close()


@fast
async def test_the_limit_of_events_never_costs_the_wish_for_no_more_calls(app):
    queue = await rig(app)
    app.next["turns"] = [Say(409, {"error": "call_limit"}, after=1.0)]
    queue.answered(now_ms())
    await asyncio.sleep(0.5)
    waiting = queue.add_event("opt_out", "voice")  # behind the post that is refused
    queue.add_event("ai_retry", "llm")
    await asyncio.sleep(5)
    later = queue.add_event("opt_out", "key")
    await queue.flush(5)
    assert list(app.events) == [waiting, later] and queue.took(waiting) and queue.took(later)
    await queue.close()


@pytest.mark.parametrize("code", ["token_invalid", "token_revoked", "token_expired"])
@pytest.mark.parametrize("route", ["turns", "metrics"])
def test_a_dead_token_drops_everything(app, code, route):
    @fast
    async def run():
        queue = await rig(app)
        told = []
        queue._app.on_dead = told.append
        app.next[route] = [refuse(401, code)]
        queue.add_turn("caller", "words")
        queue.answered(now_ms())
        await asyncio.sleep(1)
        before = len(app.requests)
        queue.add_turn("caller", "more")
        await asyncio.sleep(300)
        assert told == [code]
        assert len(app.requests) == before
        assert not queue._waiting and not queue._turns
        assert await queue.flush(5) is False
        await queue.close()

    run()


@fast
async def test_another_no_drops_the_batch_and_never_loops(app, caplog):
    queue = await rig(app)
    app.next["turns"] = [refuse(403, "action_not_allowed")]
    queue.add_turn("caller", "one")
    await queue.flush(5)
    queue.add_turn("caller", "two")
    await queue.flush(5)
    assert app.spoken() == ["two"] and len(app.requests) == 2
    assert "batch_dropped" in caplog.text
    assert await queue.resend([(0, 0)], 5)
    assert app.spoken() == ["one", "two"]
    await queue.close()


@fast
async def test_flush_ends_in_time(app):
    queue = await rig(app)
    app.always["turns"] = NO_REPLY
    queue.add_turn("caller", "x")
    start = now()
    assert await queue.flush(7) is False
    assert now() - start == pytest.approx(7)
    await queue.close()
