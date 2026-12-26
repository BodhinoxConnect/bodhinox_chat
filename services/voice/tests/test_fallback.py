"""A refused call with a `fallback` (ca3-b): the message, the forward to a staff phone, and their ends."""

import asyncio
import logging

import pytest
from call_kit import MARKED_NUMBER, Kit
from fakes import fast, now
from fakes_app import Say

from voice_service.engine.base import EngineNotReady

NUMBER = "919812345678"
MESSAGE = {
    "mode": "message", "language": "te-IN", "voice": None, "text": "Marked message of Asha Sarees.",
    "transfer_to": None, "failed_text": None,
}  # fmt: skip
FORWARD = {
    "mode": "forward", "language": "en-IN", "voice": None, "text": "Marked please wait.",
    "transfer_to": NUMBER, "failed_text": "Marked nobody is here.",
}  # fmt: skip


def refused(kit, fallback, code="no_agent"):
    kit.app.always["inbound"] = Say(409, {"error": code, "fallback": fallback})
    return kit


def played(kit):
    return [entry[2] for entry in kit.journal if entry[0] == "play"]


def transfers(kit):
    return [entry[1:] for entry in kit.journal if entry[0] == "transfer"]


def check_end(kit, began, seconds=45.0):
    """Ended in time, the room closed once, no session, nothing recorded and nothing posted."""
    assert now() - began <= seconds
    assert kit.room.count("delete") == kit.room.count("shutdown") == 1
    assert kit.journal[-2:] == ["delete", "shutdown"]
    assert [request.route for request in kit.app.requests] == ["inbound"]
    assert kit.engine.settings is None and kit.engine.events is None, "no model and no hearing"
    assert kit.recorders == [] and kit.said() == [] and kit.app.problems == []
    assert not [task for task in asyncio.all_tasks() if task is not asyncio.current_task()]


@pytest.fixture(autouse=True)
def quiet(caplog):
    """No text, name or number is ever logged."""
    caplog.set_level(logging.DEBUG)
    yield
    for word in ("Marked", "Asha", NUMBER, MARKED_NUMBER[1:]):
        assert word not in caplog.text


@fast
async def test_the_message_is_made_while_it_rings_then_played_and_the_room_ends(app):
    kit, began = refused(Kit(app), MESSAGE), now()
    await kit.run_to_end()
    assert kit.journal == [
        ("make", "fallback", MESSAGE["text"], "te-IN", "kavitha_te_conversation"),
        "subscribe",
        "publish",
        ("play", "fallback", MESSAGE["text"]),
        "stop",
        "delete",
        "shutdown",
    ]
    check_end(kit, began)


@fast
async def test_a_forward_rings_once_and_ends_when_it_is_taken(app):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.engine.line_seconds = 3.0
    await kit.run_to_end()
    assert played(kit) == [FORWARD["text"]]
    assert transfers(kit) == [(NUMBER, 25.0)]
    check_end(kit, began)


@pytest.mark.parametrize("after", [2.0, 24.0, 10_000.0], ids=["busy", "no answer", "no reply"])
@pytest.mark.parametrize("seconds", [3.0, 12.0, 18.0])
@fast
async def test_a_failed_forward_ends_with_the_whole_message_and_no_second_try(app, caplog, after, seconds):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.engine.line_seconds = seconds
    kit.room.transfer_seconds = after
    kit.room.transfer_error = RuntimeError(f"Marked {NUMBER}")
    await kit.run_to_end()
    assert played(kit) == [FORWARD["text"], FORWARD["failed_text"]]
    assert len(transfers(kit)) == (0 if seconds == 18.0 else 1), "never when nobody could answer in time"
    assert all(5.0 <= ring <= 25.0 for _, ring in transfers(kit))
    assert "fallback_played" in caplog.text and "fallback_cut" not in caplog.text
    assert now() - began >= 2 * seconds + 0.5, "the last word was heard"
    check_end(kit, began)


@pytest.mark.parametrize("why", ["no setting", "already on the line"])
@fast
async def test_without_a_possible_transfer_only_the_message_is_heard(app, why):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.room.transfer_domain = why != "no setting"
    await kit.run_to_end(**({} if why == "no setting" else {"sip.callStatus": "active"}))
    assert played(kit) == [FORWARD["failed_text"]] and transfers(kit) == []
    check_end(kit, began)


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("error", [EngineNotReady("provider_refused"), RuntimeError("Marked"), None])
@fast
async def test_without_a_voice_the_call_is_not_answered(app, fallback, error):
    kit, began = refused(Kit(app), fallback), now()
    if error:
        kit.engine.line_errors["fallback"] = error
    else:
        kit.engine.make_seconds = 10_000  # it hangs
    await kit.run_to_end()
    assert not kit.room.answered and transfers(kit) == []
    check_end(kit, began, 10)


@fast
async def test_a_forward_goes_on_without_the_sound_of_the_second_text(app):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.engine.line_errors["fallback_failed"] = EngineNotReady()
    kit.room.transfer_error = RuntimeError("busy")
    await kit.run_to_end()
    assert played(kit) == [FORWARD["text"]] and len(transfers(kit)) == 1
    check_end(kit, began)


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("how", ["breaks", "hangs"])
@fast
async def test_broken_or_hanging_speech_still_ends_the_room_in_time(app, fallback, how):
    kit, began = refused(Kit(app), fallback), now()
    kit.engine.stuck = how == "hangs"
    kit.engine.play_error = RuntimeError("Marked") if how == "breaks" else None
    await kit.run_to_end()
    assert transfers(kit) == []
    check_end(kit, began)


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("how", ["leave", "lose_connection", "cancel"])
@pytest.mark.parametrize("after", [0.2, 5.0, 12.0], ids=["sound is made", "first text", "later"])
@fast
async def test_a_hang_up_a_dropped_room_and_a_shutdown_end_it_at_once(app, fallback, how, after):
    kit, began = refused(Kit(app), fallback), now()
    kit.engine.line_seconds = 11.0 if fallback is FORWARD else 20.0
    kit.start()
    assert kit.task
    await asyncio.sleep(after)
    if how == "cancel":  # LiveKit stops the job
        kit.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await kit.task
        await kit.call.save()
    else:
        getattr(kit.room, how)()
        await kit.over()
    assert FORWARD["failed_text"] not in played(kit)
    check_end(kit, began, after + 1)


@fast
async def test_another_agent_in_the_room_is_neither_talked_over_nor_cut_off(app):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.room.other_agent = True
    await kit.run_to_end()
    assert not kit.room.answered and transfers(kit) == []
    assert kit.room.count("delete") == 0 and kit.room.count("shutdown") == 1
    assert now() - began <= 26


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("status", ["ringing", "active"])
@fast
async def test_after_a_crashed_agent_has_disappeared_the_caller_hears_the_message(app, fallback, status):
    kit, began = refused(Kit(app), fallback), now()
    kit.room.other_agent = True
    asyncio.get_running_loop().call_later(20, setattr, kit.room, "other_agent", False)
    await kit.run_to_end(**{"sip.callStatus": status})
    assert played(kit) == [fallback["failed_text"] or fallback["text"]]
    assert transfers(kit) == [], "the crashed agent may have tried one"
    check_end(kit, began)


@fast
async def test_a_caller_who_leaves_while_the_other_agent_is_waited_for_ends_the_job(app):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.room.other_agent = True
    asyncio.get_running_loop().call_later(3, kit.room.leave)
    await kit.run_to_end()
    assert not kit.room.answered and kit.room.count("shutdown") == 1 and now() - began <= 4


@pytest.mark.parametrize("after, texts", [(0.2, 0), (5.0, 1)], ids=["sound is made", "first text"])
@fast
async def test_an_agent_that_comes_meanwhile_gets_the_caller(app, after, texts):
    kit = refused(Kit(app), FORWARD)
    asyncio.get_running_loop().call_later(after, setattr, kit.room, "other_agent", True)
    await kit.run_to_end()
    assert len(played(kit)) == texts and transfers(kit) == []
    assert kit.room.count("subscribe") == texts and kit.room.count("delete") == 0


@fast
async def test_a_caller_who_is_gone_before_the_reply_to_the_transfer_is_no_failure(app, caplog):
    kit = refused(Kit(app), FORWARD)
    asyncio.get_running_loop().call_later(12, kit.room.leave)
    await kit.run_to_end()
    assert len(transfers(kit)) == 1
    assert "fallback_over" in caplog.text and "fallback_cut" not in caplog.text


@pytest.mark.parametrize(
    "code, fallback",
    [
        ("no_agent", {**MESSAGE, "text": "x" * 401}),
        ("no_agent", {**MESSAGE, "text": "  "}),
        ("no_agent", {**MESSAGE, "text": None}),
        ("no_agent", {**MESSAGE, "mode": "record"}),
        ("no_agent", {**MESSAGE, "mode": ["message"]}),
        ("no_agent", {**FORWARD, "transfer_to": "+" + NUMBER}),
        ("no_agent", {**FORWARD, "transfer_to": NUMBER + "\n"}),
        ("no_agent", {**FORWARD, "transfer_to": NUMBER + "@elsewhere.test"}),
        ("no_agent", {**FORWARD, "transfer_to": int(NUMBER)}),
        ("no_agent", {**FORWARD, "failed_text": "x" * 401}),
        ("no_agent", {"mode": "message"}),
        ("no_agent", "message"),
        ("no_agent", [MESSAGE]),
        ("line_unknown", MESSAGE),
        ("call_closed", MESSAGE),
    ],
)
@fast
async def test_what_is_not_usable_ends_the_room_unanswered(app, code, fallback):
    kit = refused(Kit(app), fallback, code)
    await kit.run_to_end()
    assert kit.journal == ["stop", "delete", "shutdown"]


@fast
async def test_a_newer_agent_keeps_the_call(app):
    kit = refused(Kit(app), MESSAGE, "stale_attempt")
    await kit.run_to_end()
    assert kit.journal == ["stop", "shutdown"]


@pytest.mark.parametrize("route, status", [("session", 409), ("inbound", 403), ("inbound", 503)])
@fast
async def test_only_a_409_of_inbound_can_hold_one(app, route, status):
    kit = Kit(app)
    app.always[route] = Say(status, {"error": "no_agent", "fallback": MESSAGE})
    await kit.run_to_end()
    assert not kit.room.answered and played(kit) == []


@fast
async def test_unknown_fields_and_an_unknown_voice_change_nothing(app):
    kit = refused(
        Kit(app), {**MESSAGE, "voice": "later", "transfer_to": NUMBER, "later": {"mode": "forward"}}
    )
    await kit.run_to_end()
    assert played(kit) == [MESSAGE["text"]] and transfers(kit) == []
    assert kit.journal[0][-1] == "kavitha_te_conversation"
