"""A refused call with a `fallback` (ca3-b): the message, the forward to a staff phone, and their ends."""

import asyncio
import logging

import pytest
from call_kit import MARKED_NUMBER, Kit
from fakes import fast, now
from fakes_app import FakeApp, Say, refuse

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


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("voice", [True, False], ids=["with a voice", "without"])
@fast
async def test_another_agent_in_the_room_is_not_talked_over_and_no_silence_is_endless(app, fallback, voice):
    kit, began = refused(Kit(app), fallback), now()
    kit.room.other_agent = True  # and it never goes
    if not voice:
        kit.engine.line_errors = {"fallback": EngineNotReady(), "fallback_failed": EngineNotReady()}
    await kit.run_to_end()
    assert not kit.room.answered and transfers(kit) == []
    assert now() - began >= 43, "one that plays the fallback is not cut off"
    check_end(kit, began)


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("status", ["ringing", "active"])
@pytest.mark.parametrize(
    "gone, make, length, heard",
    [(20, 0.5, 10, True), (23.5, 7.5, 13, True), (23.5, 2, 20, False), (1, 2, 20, True), (30, 0.5, 5, False)],
)
@fast
async def test_after_a_crashed_agent_has_disappeared_the_message_is_heard_whole_or_not_at_all(
    app, caplog, fallback, status, gone, make, length, heard
):
    kit, began = refused(Kit(app), fallback), now()
    kit.engine.make_seconds, kit.engine.line_seconds = make, length
    kit.room.other_agent = True
    asyncio.get_running_loop().call_later(gone, setattr, kit.room, "other_agent", False)
    await kit.run_to_end(**{"sip.callStatus": status})
    assert played(kit) == ([fallback["failed_text"] or fallback["text"]] if heard else [])
    assert ("fallback_played" in caplog.text) is heard and "fallback_cut" not in caplog.text
    assert ("message_no_time" in caplog.text) is not heard
    assert transfers(kit) == [], "the crashed agent may have tried one"
    check_end(kit, began)


@pytest.mark.parametrize("fallback", [MESSAGE, FORWARD], ids=["message", "forward"])
@pytest.mark.parametrize("status", ["ringing", "active"])
@fast
async def test_the_first_agent_speaks_when_a_second_one_joins_while_the_sound_is_made(app, fallback, status):
    began, first, second = now(), refused(Kit(app), fallback), refused(Kit(FakeApp()), fallback)
    first.start(**{"sip.callStatus": status})
    await asyncio.sleep(0.2)
    first.room.other_agent = second.room.other_agent = True  # each sees the other one
    second.start(**{"sip.callStatus": status})
    await first.over()
    second.room.leave()  # the first one has ended the room
    await second.over()
    assert played(first) == [fallback["failed_text"] or fallback["text"]] and not second.room.answered
    assert now() - began <= 15, "nobody waited"
    for kit in (first, second):
        assert transfers(kit) == []
        check_end(kit, began)


@fast
async def test_two_agents_that_wait_for_each_other_end_the_room(app):
    began, kits = now(), [refused(Kit(app), FORWARD), refused(Kit(app), FORWARD)]
    for kit in kits:
        kit.room.other_agent = True
    kits[0].start()
    await asyncio.sleep(5)
    kits[1].start()
    await kits[0].over()
    assert now() - began <= 45 and kits[0].room.count("delete") == 1
    kits[1].room.leave()  # the room is gone for the second one too
    await kits[1].over()
    assert now() - began <= 45
    assert not any(kit.room.answered or transfers(kit) for kit in kits)


@fast
async def test_a_caller_who_leaves_while_the_other_agent_is_waited_for_ends_the_job(app):
    kit, began = refused(Kit(app), FORWARD), now()
    kit.room.other_agent = True
    asyncio.get_running_loop().call_later(3, kit.room.leave)
    await kit.run_to_end()
    assert not kit.room.answered and transfers(kit) == []
    check_end(kit, began, 4)


@pytest.mark.parametrize(
    "after, texts",
    [(0.2, [FORWARD["failed_text"]]), (5.0, [FORWARD["text"], FORWARD["failed_text"]])],
    ids=["sound is made", "first text"],
)
@fast
async def test_when_an_agent_comes_meanwhile_the_caller_hears_the_message_and_no_phone_rings(
    app, after, texts
):
    kit, began = refused(Kit(app), FORWARD), now()
    loop = asyncio.get_running_loop()
    loop.call_later(after, setattr, kit.room, "other_agent", True)
    if after < 1:
        loop.call_later(9, setattr, kit.room, "other_agent", False)
    await kit.run_to_end()
    assert played(kit) == texts and transfers(kit) == []
    check_end(kit, began)


@pytest.mark.parametrize("route", ["inbound", "session"])
@fast
async def test_a_room_that_may_belong_to_a_granted_call_is_never_deleted_this_way(app, route):
    """Only a fallback of `inbound` proves that nobody was granted the call."""
    kit = Kit(app)
    app.always[route] = Say(409, {"error": "call_closed", "fallback": MESSAGE})
    app.always["metrics"] = refuse(401, "token_revoked")  # after a grant the app is asked first
    kit.room.other_agent = True
    await kit.run_to_end()
    assert kit.room.count("delete") == 0 and kit.room.count("shutdown") == 1
    assert not kit.room.answered and played(kit) == []


@fast
async def test_a_granted_call_that_another_agent_took_over_is_only_left(app):
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(10)
    assert kit.room.answered
    app.always["metrics"] = refuse(401, "token_revoked")
    kit.room.lose_connection()
    kit.room.other_agent = True
    await kit.over()
    assert kit.room.count("delete") == 0 and kit.room.count("shutdown") == 1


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
