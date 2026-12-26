"""The caller asks not to be phoned any more (ca3-d): the event, the true sentence, and the call goes on."""

import asyncio

import pytest
from call_kit import Kit
from fakes import fast
from fakes_app import ACTIONS, NO_CONNECTION, Say, refuse

from voice_service import phrases

LIST = "on_the_list"
NOTED = "wish_noted"


async def talking(app, opt_out: str | None = "number") -> Kit:
    """A call whose opener and greeting are over (3 s), and the caller has said something."""
    if opt_out:
        app.session_reply["opt_out"] = opt_out
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(3.5)
    await kit.engine.caller_says("Stop calling me.")
    return kit


async def hang_up(kit: Kit) -> None:
    kit.room.leave()
    await kit.over()
    assert kit.app.problems == [] and kit.result() == ("ended", "caller_hung_up", "caller")


def wishes(app) -> list[tuple[str, str]]:
    return [(key, event["code"]) for key, event in app.events.items() if event["kind"] == "opt_out"]


def answers(kit: Kit) -> list[str]:
    return [key for key in kit.said() if key in (LIST, NOTED, "number_hidden", "press_again")]


@fast
async def test_the_list_is_named_after_the_app_took_the_wish_and_the_call_goes_on(app):
    kit = await talking(app)
    app.next["turns"] = [Say(200, {"stored": 1, "duplicates": 0}, after=2.0)]
    kit.engine.events.stop_calls()
    await asyncio.sleep(1.9)
    assert answers(kit) == [], "nothing is claimed while the app has not answered"
    await asyncio.sleep(0.2)
    assert kit.journal[-1] == (
        "say",
        LIST,
        "I have put your number on our do-not-call list. We will not phone you again. "
        "Is there anything else?",
        True,
    )
    await asyncio.sleep(1)
    await kit.engine.caller_says("What are your hours?")
    await kit.engine.model_says("From 9 to 5.")
    assert not kit.task.done()
    kit.engine.events.end_requested()  # and a later end_call works as always
    await kit.over()
    assert kit.result() == ("ended", "agent_ended", "agent") and app.problems == []


@pytest.mark.parametrize(
    "plan",
    [NO_CONNECTION, Say(500), refuse(422, "invalid"), refuse(409, "call_limit"), Say(200, {}, after=6)],
)
@fast
async def test_without_a_yes_of_the_app_the_list_is_never_named(app, plan):
    kit = await talking(app)
    await asyncio.sleep(3)  # what the caller said is sent already
    app.always["turns"] = plan
    kit.engine.events.stop_calls()
    await asyncio.sleep(5.5)
    assert answers(kit) == [NOTED]
    app.always.clear()
    await hang_up(kit)


@fast
async def test_a_wish_that_was_only_noted_is_sent_until_the_app_has_it(app):
    kit = await talking(app)
    app.always["turns"] = NO_CONNECTION
    kit.engine.events.stop_calls()
    await asyncio.sleep(7)
    app.always.clear()
    await hang_up(kit)
    assert answers(kit) == [NOTED] and wishes(app) == [("opt_out:1", "voice")]


@fast
async def test_a_second_wish_gets_the_sentence_again_and_no_second_event(app):
    kit = await talking(app)
    kit.engine.events.stop_calls()
    kit.engine.events.stop_calls()  # while the first one is being answered
    await asyncio.sleep(4)
    assert answers(kit) == [LIST]
    kit.engine.events.stop_calls()
    await asyncio.sleep(2)
    assert answers(kit) == [LIST, LIST]
    await hang_up(kit)
    assert wishes(app) == [("opt_out:1", "voice")]


@fast
async def test_a_hidden_number_is_never_said_to_be_on_the_list(app):
    kit = await talking(app, "hidden")
    kit.engine.events.stop_calls()
    await asyncio.sleep(2)
    assert answers(kit) == ["number_hidden"]
    await hang_up(kit)
    assert wishes(app) == [("opt_out:1", "voice")]


@pytest.mark.parametrize("order", ["wish first", "end first"])
@pytest.mark.parametrize("told", [0.0, 3.0])
def test_the_wish_and_end_call_in_one_reply(app, order, told):
    @fast
    async def run():
        kit = await talking(app)
        kit.engine.tell_seconds = told
        events = kit.engine.events
        for tool in (
            (events.stop_calls, events.end_requested)
            if order == "wish first"
            else (events.end_requested, events.stop_calls)
        ):
            tool()
        await asyncio.sleep(5)
        assert answers(kit) == [LIST] and "goodbye" not in kit.said() and not kit.task.done()
        await hang_up(kit)

    run()


@pytest.mark.parametrize("after", [0.5, 2.0])  # during the goodbye of 1 s, or in the 1.5 s after it
@fast
async def test_a_wish_during_the_goodbye_stops_the_end(app, after):
    kit = await talking(app)
    kit.engine.events.end_requested()
    await asyncio.sleep(after)
    kit.engine.events.stop_calls()
    await asyncio.sleep(4)
    assert kit.said()[-1] == LIST and not kit.task.done()
    await hang_up(kit)


@fast
async def test_a_wish_while_the_room_is_being_closed_still_reaches_the_app(app):
    kit = await talking(app)
    kit.engine.stop_seconds = 0.5
    kit.room.leave()
    await asyncio.sleep(0.2)
    kit.engine.events.stop_calls()
    await kit.over()
    assert answers(kit) == [] and wishes(app) == [("opt_out:1", "voice")]


@fast
async def test_a_wish_just_before_a_hang_up_still_reaches_the_app(app):
    kit = await talking(app)
    kit.engine.events.stop_calls()
    await hang_up(kit)
    assert wishes(app) == [("opt_out:1", "voice")]


@fast
async def test_a_wish_in_the_last_seconds_leaves_the_goodbye_of_the_limit_alone(app):
    app.grant["max_call_seconds"] = 20
    kit = await talking(app)
    await asyncio.sleep(8)  # 12.5 s: the goodbye of the limit has begun
    kit.engine.events.stop_calls()
    await kit.over()
    assert answers(kit) == [] and "goodbye_limit" in kit.said()
    assert wishes(app) == [("opt_out:1", "voice")] and kit.result() == ("ended", "max_length", "limit")


@fast
async def test_a_wish_during_an_action_leaves_the_action_alone(app):
    app.session_reply["actions"] = ACTIONS
    kit = await talking(app)
    app.next["actions/send_whatsapp"] = [Say(200, {"state": "done", "code": "sent", "id": None, "data": None,
                                                   "replayed": False}, after=5.0)]  # fmt: skip
    work = kit.engine.events.act("send_whatsapp", {"text": "Hello"})
    kit.engine.events.stop_calls()
    await asyncio.sleep(2)
    assert answers(kit) == [LIST] and not work.done()
    assert (await work).done
    await hang_up(kit)


@fast
async def test_the_silence_rule_waits_for_the_answer_to_the_wish(app):
    app.session_reply["limits"]["silence_seconds"] = 2
    kit = await talking(app)
    app.next["turns"] = [Say(200, {}, after=4.5)]
    kit.engine.events.stop_calls()
    await asyncio.sleep(5)
    assert "still_there" not in kit.said() and answers(kit) == [LIST]
    await hang_up(kit)


def test_only_one_sentence_names_the_list():
    naming = [key for key, texts in phrases.PHRASES.items() if "do-not-call" in str(texts["en-IN"])]
    assert naming == [LIST]
