"""The browser test call (design 3.2): the claim first, then the wait for the person."""

import asyncio
import logging

import pytest
from call_kit import WEB, Kit
from fakes import T0, fast
from fakes_app import CLAIM, NO_CONNECTION, NO_REPLY, refuse

CLAIM_CODES = [
    "claim_unknown", "claim_expired", "claim_used", "call_closed", "voice_off", "line_off", "no_agent",
    "plan_off", "workspace_suspended", "workspace_busy", "platform_busy",
]  # fmt: skip


def web(app, **more) -> Kit:
    app.grant["channel"] = "web_test"
    return Kit(app, metadata=WEB, **more)


def loop_time() -> float:
    return asyncio.get_running_loop().time()


@fast
async def test_the_claim_is_swapped_first_and_the_service_speaks_only_when_the_person_is_there(app):
    kit = web(app)
    kit.start_web(join_after=6.0)
    await asyncio.sleep(5.9)
    assert [request.route for request in app.requests] == ["claim", "session"], "no `inbound` on this way"
    assert app.bodies("claim")[0]["claim"] == CLAIM and app.times("claim") == [T0]
    assert kit.engine.settings.channel == "web_test", "the engine leaves phone noise removal off"
    assert not kit.room.answered and kit.said() == [], "prepared, but silent until somebody is there"
    await asyncio.sleep(0.2)
    assert kit.journal[:3] == [
        "subscribe",
        "publish",
        ("say", "notice_ai", app.session_reply["notice"]["ai_text"], False),
    ]
    assert app.events["answered"]["at_ms"] == round((T0 + 6) * 1000), "joining counts as the answer"
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"], "the service ends the room of a test"
    assert app.problems == []


@fast
async def test_the_17_seconds_do_not_apply_and_a_join_after_19_seconds_still_works(app):
    kit = web(app, created_ago=10.0)
    kit.start_web(join_after=19.0)
    await asyncio.sleep(19.5)
    assert kit.room.answered
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_nobody_joins_within_20_seconds_of_the_claim_reply(app):
    kit = web(app)
    app.next["claim"] = [refuse(503, "busy")]  # granted at the second try, 1.5 s later
    kit.start_web(join_after=None)
    await kit.over()
    assert not kit.room.answered and kit.said() == []
    assert kit.result() == ("not_answered", "not_answered", "service")
    assert kit.journal == ["stop", "delete", "shutdown"]
    assert loop_time() == pytest.approx(21.5, abs=0.01), "20 s from the reply to `claim`"


@fast
async def test_a_person_who_joins_and_leaves_before_the_answer(app):
    kit = web(app)
    kit.engine.prepare_seconds = 3
    kit.start_web(join_after=1.0)
    await asyncio.sleep(2)
    kit.room.leave()
    await kit.over()
    assert not kit.room.answered
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.finish["answered_at_ms"] is None


@fast
async def test_the_app_closing_the_room_ends_the_test_as_a_hang_up(app):
    kit = web(app)
    kit.start_web()
    await asyncio.sleep(5)
    kit.room._gone.set()  # "End call" was pressed: the app deleted the room
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.finish["duration_seconds"] == 4


@pytest.mark.parametrize("code", CLAIM_CODES)
@fast
async def test_a_refused_claim_ends_the_room_without_a_finish(app, code):
    kit = web(app)
    app.always["claim"] = refuse(409, code)  # claim_used is also what a new agent gets after a crash
    kit.start_web()
    await kit.over()
    assert [request.route for request in app.requests] == ["claim"], "no second claim and no finish"
    assert not kit.room.answered and kit.said() == []
    assert kit.journal == ["stop", "delete", "shutdown"], "the browser sees the end, not a silent room"
    assert loop_time() < 0.1, "at once"


@pytest.mark.parametrize("lost", [NO_REPLY, NO_CONNECTION])
@fast
async def test_a_claim_without_a_reply_is_never_tried_again(app, lost):
    kit = web(app)
    app.always["claim"] = lost
    kit.start_web()
    await kit.over()
    assert len(app.bodies("claim")) <= 1 and len([r for r in app.requests if r.route != "claim"]) == 0
    assert not kit.room.answered and kit.journal == ["stop", "delete", "shutdown"]
    assert loop_time() <= 8.01


@fast
async def test_a_received_429_or_5xx_is_tried_again_for_up_to_8_seconds(app):
    kit = web(app)
    app.always["claim"] = refuse(503, "unavailable")
    kit.start_web()
    await kit.over()
    assert len(app.bodies("claim")) > 1 and loop_time() <= 8.01
    assert app.finishes == [] and kit.journal == ["stop", "delete", "shutdown"]


@pytest.mark.parametrize("problem", ["connection lost", "another agent"])
@fast
async def test_a_refused_claim_only_leaves_when_the_room_may_not_be_ours(app, problem):
    kit = web(app)
    app.always["claim"] = refuse(409, "claim_used")
    kit.room.connected = problem != "connection lost"
    kit.room.other_agent = problem == "another agent"
    kit.start_web()
    await kit.over()
    assert kit.journal == ["stop", "shutdown"]


@fast
async def test_a_refused_session_of_a_test_gets_a_finish_and_the_room_is_ended(app):
    kit = web(app)
    app.always["session"] = refuse(409, "voice_off")
    kit.start_web()
    await kit.over()
    assert kit.result() == ("not_answered", "session_refused", "service") and not kit.room.answered
    assert kit.journal == ["stop", "delete", "shutdown"]


@fast
async def test_the_metadata_is_never_logged(app, caplog):
    with caplog.at_level(logging.DEBUG):
        kit = web(app)
        kit.start_web()
        await asyncio.sleep(4)
        kit.room.leave()
        await kit.over()
        refused = web(app)
        app.always["claim"] = refuse(409, "claim_used")
        refused.start_web()
        await refused.over()
    assert CLAIM not in caplog.text and "bvc_" not in caplog.text and "web-user" not in caplog.text
    assert "code=claim_refused" in caplog.text and "status=claim_used" in caplog.text
