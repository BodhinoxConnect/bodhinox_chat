"""Granted before answer: every way a call can fail to start (design 3.5), both columns of the table.

In no case may the room see a subscribe or a publish while the phone rings. After a takeover the caller is on
the line already, so one "sorry" sentence may be spoken, and nothing else.
"""

import asyncio
import logging

import pytest
from call_kit import WEB, Kit, takeover
from fakes import fast, now
from fakes_app import NO_CONNECTION, NO_REPLY, Say, refuse

from voice_service.engine.base import EngineNotReady

INBOUND_CODES = [
    "line_unknown", "voice_off", "line_paused", "line_off", "no_agent", "plan_off", "workspace_suspended",
    "workspace_busy", "platform_busy", "call_closed",
]  # fmt: skip


def bad_session(change):
    def setup(kit):
        change(kit.app.session_reply)

    return setup


def no_ai_text(reply):
    reply["notice"]["ai_text"] = "  "


def no_recording_text(reply):
    reply["notice"]["recording_text"] = ""


def other_language(reply):
    reply["agent"]["language"] = "ta-IN"


def engine_error(error):
    def setup(kit):
        kit.engine.prepare_error = error

    return setup


def slow_engine(kit):
    kit.engine.prepare_seconds = 60


def always(route, plan):
    def setup(kit):
        kit.app.always[route] = plan

    return setup


# name, setup, finish while ringing, finish after a takeover, what happens to the room
SERVICE = "service"
CASES = [
    *[
        (f"inbound 409 {code}", always("inbound", refuse(409, code)), None, None, "end")
        for code in INBOUND_CODES
    ],
    ("inbound 409 stale_attempt", always("inbound", refuse(409, "stale_attempt")), None, None, "leave"),
    ("inbound without a reply", always("inbound", NO_REPLY), None, None, "end"),
    ("inbound without a connection", always("inbound", NO_CONNECTION), None, None, "end"),
    ("inbound 503", always("inbound", refuse(503, "unavailable")), None, None, "end"),
    *[
        (
            f"session 409 {code}",
            always("session", refuse(409, code)),
            ("not_answered", "session_refused", SERVICE),
            ("ended", "session_refused", SERVICE),
            "end",
        )
        for code in ("voice_off", "line_off", "no_agent", "call_closed")
    ],
    ("session 401 token_revoked", always("session", refuse(401, "token_revoked")), None, None, "leave"),
    ("session 401 token_invalid", always("session", refuse(401, "token_invalid")), None, None, "end"),
    ("session 401 token_expired", always("session", refuse(401, "token_expired")), None, None, "end"),
    (
        "session without a reply",
        always("session", NO_REPLY),
        ("failed", "service_error", SERVICE),
        ("ended", "service_error", SERVICE),
        "end",
    ),
    *[
        (
            f"session fails a check: {change.__name__}",
            bad_session(change),
            ("failed", "service_error", SERVICE),
            ("ended", "service_error", SERVICE),
            "end",
        )
        for change in (no_ai_text, no_recording_text, other_language)
    ],  # fmt: skip
    *[
        (name, setup, ("failed", "provider_error", SERVICE), ("ended", "provider_error", SERVICE), "end")
        for name, setup in (
            ("engine not ready", engine_error(EngineNotReady())),
            ("Sarvam refuses the key or has no credit", engine_error(EngineNotReady("provider_refused"))),
            ("engine breaks", engine_error(RuntimeError("marked-words"))),
            ("engine too slow", slow_engine),
        )
    ],
]


def check_room(kit, action):
    assert kit.room.count("shutdown") == 1, "the job must always end, or saving never starts"
    assert kit.room.count("delete") == (1 if action == "end" else 0)
    assert kit.journal[-1] == "shutdown"


@pytest.mark.parametrize(
    "name, setup, ringing, _after_takeover, action", CASES, ids=[case[0] for case in CASES]
)
@fast
async def test_a_ringing_phone_is_never_answered(app, name, setup, ringing, _after_takeover, action):
    kit = Kit(app)
    setup(kit)
    await kit.run_to_end()
    assert not kit.room.answered, "subscribe or publish without a grant and a valid session"
    assert kit.said() == []
    assert kit.result() == ringing
    if ringing:
        assert (kit.finish["answered_at_ms"], kit.finish["duration_seconds"]) == (None, None)
        assert (kit.finish["recording"], kit.finish["engine"]) == ("none", "fake")
    check_room(kit, action)
    assert app.problems == [] or "session: token_invalid" in app.problems or name.startswith("inbound 409")
    assert len(app.finishes) <= 1


@pytest.mark.parametrize(
    "name, setup, _ringing, after_takeover, action", CASES, ids=[case[0] for case in CASES]
)
@pytest.mark.parametrize("known_by", ["the app", "LiveKit"])
@fast
async def test_after_a_takeover_the_same_failure_ends_a_real_call(
    app, known_by, name, setup, _ringing, after_takeover, action
):
    kit = Kit(app)
    # Either the app knows the answer time, or the first agent died before its `answered` event arrived.
    takeover(app, answered_ago=30.0 if known_by == "the app" else None)
    setup(kit)
    await kit.run_to_end(**{"sip.callStatus": "active"} if known_by == "LiveKit" else {})
    assert kit.room.count("subscribe") == 0, "no conversation is started"
    assert [key for key in kit.said() if key != "sorry"] == []
    assert kit.result() == after_takeover
    if after_takeover:
        answered = app.started_at_ms + (10_000 if known_by == "the app" else 0)
        assert kit.finish["answered_at_ms"] == answered, "an answered call always carries its answer time"
        assert kit.finish["duration_seconds"] == round((kit.finish["ended_at_ms"] - answered) / 1000)
    check_room(kit, action)


@fast
async def test_sip_fields_missing_means_no_post_and_no_answer(app, caplog):
    for broken in (
        {"sip.callID": ""},
        {"sip.trunkID": "has space"},
        {"sip.trunkPhoneNumber": "not-a-number"},
    ):
        kit = Kit(app)
        await kit.run_to_end(**broken)
        assert app.requests == [] and not kit.room.answered
        check_room(kit, "end")
    assert "code=sip_fields_missing" in caplog.text


@fast
async def test_a_job_with_neither_a_claim_nor_a_sip_participant_ends_without_a_post(app):
    kit = Kit(app)
    kit.task = asyncio.create_task(kit.call.run())
    await kit.over()
    assert app.requests == [] and not kit.room.answered
    check_room(kit, "leave")
    assert asyncio.get_running_loop().time() == pytest.approx(5.0, abs=0.01)


# ---- the 17 s limit ----


@fast
async def test_the_17_seconds_run_out_while_every_part_stays_within_its_own_limit(app):
    kit = Kit(app, created_ago=3.0)
    app.next["inbound"] = [NO_REPLY, NO_REPLY]  # granted at the third try, after 5.5 s
    app.next["session"] = [NO_REPLY, Say(200, app.session_reply, after=2.0)]  # 4.75 s
    kit.engine.prepare_seconds = 3.9
    await kit.run_to_end()
    assert not kit.room.answered
    assert kit.result() == ("failed", "service_error", "service")
    check_room(kit, "end")
    assert asyncio.get_running_loop().time() == pytest.approx(14.0, abs=0.01)


@fast
async def test_the_17_seconds_count_from_the_room_also_when_the_job_starts_late(app):
    kit = Kit(app, created_ago=14.0)  # sending the job and a cold start took 14 s
    kit.engine.prepare_seconds = 3.5
    await kit.run_to_end()
    assert not kit.room.answered, "the caller has heard ringing for 17 s already"
    assert kit.result() == ("failed", "service_error", "service")
    assert asyncio.get_running_loop().time() == pytest.approx(3.0, abs=0.01)


@fast
async def test_before_the_grant_the_17_seconds_end_without_a_finish(app):
    kit = Kit(app, created_ago=12.0)
    app.always["inbound"] = NO_REPLY
    await kit.run_to_end()
    assert not kit.room.answered and app.finishes == []
    check_room(kit, "end")
    assert asyncio.get_running_loop().time() == pytest.approx(5.0, abs=0.01)


@pytest.mark.parametrize("created_ago", [None, -30.0, 61.0])
@fast
async def test_a_creation_time_that_cannot_be_believed_counts_from_the_join(app, created_ago):
    kit = Kit(app, created_ago=created_ago)
    kit.engine.prepare_seconds = 3.5
    kit.start()
    await asyncio.sleep(5)
    assert kit.room.answered, "missing, in the future or older than 60 s: the 17 s count from our join"
    kit.room.leave()
    await kit.over()


@fast
async def test_after_a_takeover_the_17_seconds_count_from_the_join(app):
    kit = Kit(app, created_ago=16.5)  # the room is as old as the first agent's call
    takeover(app)
    kit.start()
    await asyncio.sleep(5)
    assert kit.room.answered
    kit.room.leave()
    await kit.over()


# ---- the caller leaves while it rings ----


@fast
async def test_a_caller_who_leaves_while_it_rings_is_sent_as_ended_without_an_answer(app):
    kit = Kit(app)
    kit.engine.prepare_seconds = 3
    kit.start()
    await asyncio.sleep(1)
    kit.room.leave()
    await kit.over()
    assert not kit.room.answered
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert (kit.finish["answered_at_ms"], kit.finish["duration_seconds"]) == (None, None)
    check_room(kit, "leave")


@fast
async def test_a_caller_who_leaves_before_the_grant_gets_no_finish(app):
    kit = Kit(app)
    app.always["inbound"] = NO_REPLY
    kit.start()
    await asyncio.sleep(1)
    kit.room.leave()
    await kit.over()
    assert app.finishes == [] and not kit.room.answered
    check_room(kit, "leave")


@fast
async def test_a_caller_cut_off_by_the_ringing_time_is_not_answered(app, monkeypatch):
    # Our own 17 s end the room before LiveKit's ringing time does. This row is for the day that changes.
    monkeypatch.setattr("voice_service.call.RING_LIMIT", 25.0)
    kit = Kit(app, created_ago=16.0)
    kit.engine.prepare_seconds = 3.9
    kit.start()
    await asyncio.sleep(3.5)
    kit.room.leave()
    await kit.over()
    assert not kit.room.answered
    assert kit.result() == ("not_answered", "not_answered", "service")
    check_room(kit, "leave")


@fast
async def test_after_a_takeover_a_caller_who_leaves_is_a_finished_call(app):
    kit = Kit(app)
    takeover(app)
    kit.engine.prepare_seconds = 3
    kit.start()
    await asyncio.sleep(1)
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.finish["answered_at_ms"] == app.started_at_ms + 10_000 and kit.finish["duration_seconds"] == 31
    check_room(kit, "leave")


# ---- leave, or end the room ----


@pytest.mark.parametrize("problem", ["connection lost", "another agent"])
@fast
async def test_without_a_token_a_room_that_may_belong_to_another_agent_is_only_left(app, problem):
    kit = Kit(app)
    app.always["inbound"] = refuse(409, "voice_off")
    kit.room.connected = problem != "connection lost"
    kit.room.other_agent = problem == "another agent"
    await kit.run_to_end()
    check_room(kit, "leave")


@fast
async def test_an_old_agent_that_wakes_up_leaves_and_never_deletes_the_room(app):
    kit = Kit(app)
    app.always["inbound"] = refuse(409, "stale_attempt")
    await kit.run_to_end()
    assert kit.journal == ["stop", "shutdown"]


@pytest.mark.parametrize("revoked", [False, True])
@fast
async def test_the_question_to_the_app_while_it_rings_is_a_post_of_zeros(app, revoked):
    # Before the room of a call with a token is ended, but may belong to another agent, the totals are posted.
    # While it rings they are all empty, so the app stores zeros; a revoked token means "only leave".
    kit = Kit(app)
    if revoked:
        app.always["metrics"] = refuse(401, "token_revoked")
    kit.engine.prepare_seconds = 3
    kit.start()
    await asyncio.sleep(1)
    kit.room.other_agent = True
    kit.room.lose_connection()
    await kit.over()
    assert app.bodies("metrics") == [
        {
            "caller_turns": 0,
            "agent_turns": 0,
            "interruptions": 0,
            "first_reply_ms": None,
            "reply_p50_ms": None,
            "reply_p95_ms": None,
            "stop_p90_ms": None,
            "stt_seconds": None,
            "tts_characters": None,
            "llm_input_tokens": None,
            "llm_output_tokens": None,
        }
    ]
    assert app.bodies("turns") == [] and not kit.room.answered
    assert (kit.result() is None) == revoked
    check_room(kit, "leave" if revoked else "end")


@fast
async def test_a_wrong_clock_answers_nothing_and_says_so(caplog):
    from fakes_app import FakeApp

    app = FakeApp(clock=lambda: now() + 500)  # the app's clock is more than 120 s away from ours
    kit = Kit(app)
    kit.client._clock = now  # the service's own clock
    with caplog.at_level(logging.INFO):
        await kit.run_to_end()
    assert not kit.room.answered and app.finishes == []
    assert "code=clock_wrong" in caplog.text
    check_room(kit, "end")


@fast
async def test_the_third_crash_gets_no_token_and_the_room_is_ended(app):
    kit = Kit(app)
    app.always["inbound"] = refuse(409, "call_closed")
    await kit.run_to_end(**{"sip.callStatus": "active"})
    assert not kit.room.answered and kit.said() == []
    check_room(kit, "end")


# ---- the takeover's sorry sentence ----


@fast
async def test_after_a_takeover_one_sorry_sentence_is_said_before_the_end(app):
    kit = Kit(app)
    takeover(app)
    kit.engine.prepare_error = EngineNotReady()
    await kit.run_to_end()
    assert kit.journal == ["publish", ("say", "sorry", "Sorry, something went wrong on our side.", False),
                           "stop", "delete", "shutdown"]  # fmt: skip
    assert kit.result() == ("ended", "provider_error", "service")
    assert app.spoken() == ["Sorry, something went wrong on our side."]


@fast
async def test_the_sorry_sentence_never_takes_more_than_2_seconds(app):
    kit = Kit(app)
    takeover(app)
    kit.engine.prepare_error = EngineNotReady()
    kit.engine.say_seconds = 30  # speech does not work in time
    kit.start()
    await kit.task
    assert asyncio.get_running_loop().time() == pytest.approx(2.0, abs=0.3)
    check_room(kit, "end")


@fast
async def test_without_a_known_language_a_takeover_ends_without_words(app):
    kit = Kit(app)
    takeover(app)
    app.always["session"] = refuse(409, "call_closed")
    await kit.run_to_end()
    assert kit.said() == [] and kit.room.count("publish") == 0
    assert kit.result() == ("ended", "session_refused", "service")


@fast
async def test_after_a_takeover_past_the_time_limit_the_call_ends_with_max_length(app):
    kit = Kit(app)
    takeover(app, answered_ago=301.0, started_ago=310.0)
    await kit.run_to_end()
    assert kit.room.count("subscribe") == 0 and kit.said() == []
    assert kit.result() == ("ended", "max_length", "limit")
    assert kit.finish["duration_seconds"] == 301
    check_room(kit, "end")


def test_web_metadata_marks_a_browser_test():
    from voice_service.call import read_claim

    assert read_claim(WEB) and read_claim(None) is None and read_claim("") is None
    assert read_claim('{"v":2,"claim":"' + WEB[16:-2] + '"}') is None
    assert read_claim('{"v":1,"claim":"bvc_short"}') is None
    assert read_claim("[1]") is None and read_claim("not json") is None


# ---- another agent has the call, or our own connection is lost ----


@fast
async def test_a_token_revoked_while_a_takeover_is_prepared_only_leaves_without_a_word(app):
    kit = Kit(app)
    takeover(app)
    app.always["turns"] = app.always["metrics"] = refuse(401, "token_revoked")
    kit.engine.prepare_seconds = 60
    await kit.run_to_end(**{"sip.callStatus": "active"})
    assert kit.said() == [] and "publish" not in kit.journal, "the new agent is talking"
    assert app.finishes == []
    check_room(kit, "leave")


@pytest.mark.parametrize("taken", [False, True])
@fast
async def test_our_own_lost_connection_while_it_rings_is_no_hang_up(app, taken):
    kit = Kit(app)
    if taken:
        takeover(app)
    kit.engine.prepare_seconds = 3
    kit.start(**{"sip.callStatus": "active" if taken else "ringing"})
    await asyncio.sleep(1)
    kit.room.lose_connection()
    await kit.over()
    assert kit.result() == ("ended" if taken else "failed", "service_error", "service")
    assert kit.said() == [] and not kit.room.answered
    check_room(kit, "end")


@fast
async def test_a_lost_connection_before_the_grant_only_leaves(app):
    kit = Kit(app)
    app.always["inbound"] = NO_REPLY
    kit.start()
    await asyncio.sleep(1)
    kit.room.lose_connection()
    await kit.over()
    assert app.finishes == []
    check_room(kit, "leave")
