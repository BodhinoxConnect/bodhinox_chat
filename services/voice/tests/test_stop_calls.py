"""The caller asks not to be phoned any more (ca3-d): the event, the true sentence, and the call goes on."""

import asyncio
import logging

import pytest
from call_kit import MARKED_NUMBER, Kit
from fakes import fast, now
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


@pytest.mark.parametrize("waits", [0.0, 3.0])  # for the lock, while another line is said
@pytest.mark.parametrize("by_key", [False, True])
def test_an_answer_or_a_question_gives_way_to_the_goodbye_of_the_limit(app, waits, by_key):
    app.grant["max_call_seconds"] = 60

    @fast
    async def run():
        kit = await talking(app)
        kit.engine.say_seconds = 6
        app.session_reply["limits"]["silence_seconds"] = 60
        kit.call._silence.busy("test", True)
        await asyncio.sleep(47 - (1.5 if by_key else 0))  # 51.5 s: the goodbye begins at 52 s
        if by_key:
            kit.room.on_key("9")
            await asyncio.sleep(1.49)
        if waits:
            await kit.call._speaking.acquire()
            asyncio.get_running_loop().call_later(0.6, kit.call._speaking.release)
        if not by_key:
            kit.engine.events.stop_calls()
        began = now()
        while "goodbye_limit" not in kit.said():  # noqa: ASYNC110
            await asyncio.sleep(0.05)
        assert now() - began <= 0.75
        assert answers(kit) == ([] if waits else ["press_again" if by_key else LIST])
        await kit.over()
        texts = app.spoken()
        assert "The time for this call is over. Thank you for calling. Goodbye." in texts, "said to its end"
        assert kit.result() == ("ended", "max_length", "limit")

    run()


@fast
async def test_a_wish_while_end_call_still_waits_drops_the_goodbye(app):
    kit = await talking(app)
    kit.engine.tell_seconds = 5.0
    kit.engine.events.end_requested()
    await asyncio.sleep(1)
    kit.engine.events.stop_calls()  # answered long before told() is over
    await asyncio.sleep(7)
    assert answers(kit) == [LIST] and "goodbye" not in kit.said() and not kit.task.done()
    await hang_up(kit)


@fast
async def test_a_wish_after_the_job_was_cancelled_leaves_no_task_behind(app):
    kit = await talking(app)
    kit.engine.stop_seconds = 0.5
    kit.task.cancel()
    await asyncio.sleep(0.2)
    kit.engine.events.stop_calls()
    await asyncio.gather(kit.task, return_exceptions=True)
    assert kit.call._tasks == set() and kit.result() is None
    await kit.call.save()
    assert wishes(app) == [("opt_out:1", "voice")] and kit.result() == ("ended", "service_error", "service")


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


# ---- key 9 ----


async def press(kit: Kit, keys: str, gap: float = 0.4) -> None:
    for digit in keys:
        kit.room.on_key(digit)
        await asyncio.sleep(gap)


@fast
async def test_key_9_twice_is_the_wish_and_once_is_only_a_question(app):
    kit = await talking(app)
    kit.room.on_key("9")
    await asyncio.sleep(1.4)
    assert answers(kit) == [], "it may be the start of a number"
    await asyncio.sleep(1.6)
    assert kit.journal[-1] == ("say", "press_again", "To get no more calls from us, press 9 again.", True)
    assert answers(kit) == ["press_again"] and wishes(app) == []
    kit.room.on_key("9")
    await asyncio.sleep(4)
    assert answers(kit) == ["press_again", LIST] and wishes(app) == [("opt_out:1", "key")]
    await press(kit, "99", gap=3)  # it is on the list already
    assert answers(kit) == ["press_again", LIST] and len(wishes(app)) == 1
    await hang_up(kit)


# The question begins 1.5 s after the first press and takes 1 s.
@pytest.mark.parametrize("gap, counts", [(1.6, True), (12.4, True), (12.6, False)])
def test_the_second_press_counts_until_10_seconds_after_the_question(app, gap, counts):
    @fast
    async def run():
        kit = await talking(app)
        kit.room.on_key("9")
        await asyncio.sleep(gap)
        kit.room.on_key("9")
        await asyncio.sleep(4)
        assert answers(kit) == ["press_again", LIST if counts else "press_again"]
        await hang_up(kit)
        assert wishes(app) == ([("opt_out:1", "key")] if counts else [])

    run()


@fast
async def test_the_second_press_counts_only_once_the_question_is_heard(app):
    kit = await talking(app)
    kit.engine.before_say = 6  # the model still speaks
    kit.room.on_key("9")
    await asyncio.sleep(4)
    kit.room.on_key("9")
    await asyncio.sleep(5)  # 9 s: the question was heard from 7.5 to 8.5 s
    assert answers(kit) == ["press_again"]
    await asyncio.sleep(9)
    kit.room.on_key("9")
    await asyncio.sleep(3)
    assert answers(kit) == ["press_again", LIST]
    await hang_up(kit)


@pytest.mark.parametrize("opt_out", ["number", "hidden"])
@pytest.mark.parametrize(
    "keys", ["9876501239", "9429", "99", "999999", "1239", "9#", "0", "*", "", "99999 99999"]
)
def test_a_typed_number_is_never_a_wish_or_a_question(app, keys, opt_out):
    @fast
    async def run():
        kit = await talking(app, opt_out)
        await press(kit, keys)
        await asyncio.sleep(3)
        assert answers(kit) == []
        await hang_up(kit)
        assert wishes(app) == []

    run()


@pytest.mark.parametrize("keys", ["9876501239", "1", "19", "91", "99"])
def test_a_number_typed_after_the_question_confirms_nothing(app, keys):
    @fast
    async def run():
        kit = await talking(app)
        kit.room.on_key("9")
        await asyncio.sleep(3)
        await press(kit, keys)
        await asyncio.sleep(2)
        assert answers(kit) == ["press_again"]
        kit.room.on_key("9")  # alone again: after another key it is a first one, and only asks
        await asyncio.sleep(3)
        assert answers(kit) == ["press_again", LIST if keys == "99" else "press_again"]
        await hang_up(kit)

    run()


@fast
async def test_a_wish_by_voice_makes_a_waiting_question_needless(app):
    kit = await talking(app)
    async with kit.call._speaking:
        kit.room.on_key("9")
        await asyncio.sleep(2)
        kit.engine.events.stop_calls()
        await asyncio.sleep(1)
    await asyncio.sleep(3)
    assert answers(kit) == [LIST]
    await hang_up(kit)


@fast
async def test_a_caller_who_hangs_up_right_after_the_second_9_is_believed(app):
    kit = await talking(app)
    kit.room.on_key("9")
    await asyncio.sleep(3)
    kit.room.on_key("9")
    await asyncio.sleep(0.1)
    await hang_up(kit)
    assert wishes(app) == [("opt_out:1", "key")]


@fast
async def test_a_first_9_after_the_end_starts_nothing(app):
    kit = await talking(app)
    kit.engine.stop_seconds = 0.9
    kit.room.on_key("9")
    await asyncio.sleep(1.0)
    kit.room.leave()
    await kit.task
    assert kit.call._question is None and answers(kit) == []
    await kit.call.save()
    assert kit.call._question is None and wishes(app) == []


@fast
async def test_a_9_after_a_taken_wish_does_not_hold_up_the_end(app):
    kit = await talking(app)
    kit.engine.events.stop_calls()
    await asyncio.sleep(3)
    kit.engine.events.end_requested()
    await asyncio.sleep(0.5)
    kit.room.on_key("9")
    await kit.over()
    assert kit.result() == ("ended", "agent_ended", "agent")


@fast
async def test_a_9_counts_for_the_silence_rule_as_a_word_does(app):
    app.session_reply["limits"]["silence_seconds"] = 4
    kit = await talking(app)
    while kit.said().count("still_there") < 2:  # noqa: ASYNC110
        await asyncio.sleep(0.5)
    await asyncio.sleep(1)
    kit.room.on_key("9")
    await asyncio.sleep(8)  # the question, and then one more quiet period
    assert "goodbye_silence" not in kit.said() and kit.said()[-1] == "still_there"
    await hang_up(kit)


@fast
async def test_keys_count_only_after_the_whole_notice(app):
    app.session_reply["opt_out"] = "number"
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(0.5)
    kit.room.on_key("9")  # stands alone, but the notice is being said
    await asyncio.sleep(5)
    assert answers(kit) == []
    await hang_up(kit)
    assert wishes(app) == []


@fast
async def test_without_opt_out_no_key_is_listened_to(app):
    kit = await talking(app, None)
    assert kit.room.on_key is None
    await hang_up(kit)


@fast
async def test_a_dropped_question_that_is_reported_late_opens_nothing(app):
    kit = await talking(app)
    say, late = kit.engine.say, []

    async def spy(line, interruptible, begun=None):
        late.append(begun)
        return await say(line, interruptible, begun)

    kit.engine.say = spy
    await press(kit, "9", gap=1.6)
    kit.room.on_key("5")
    late[0]()
    await asyncio.sleep(3)
    await press(kit, "9", gap=3)
    assert len(late) == 2, "a new question, no answer"
    await hang_up(kit)
    assert wishes(app) == []


@fast
async def test_a_hidden_number_is_told_after_the_second_9(app):
    kit = await talking(app, "hidden")
    await press(kit, "99", gap=3)
    assert answers(kit) == ["press_again", "number_hidden"]
    await hang_up(kit)
    assert wishes(app) == [("opt_out:1", "key")]


@fast
async def test_the_first_9_stops_a_goodbye_and_the_second_counts_while_the_room_closes(app):
    kit = await talking(app)
    kit.engine.events.end_requested()
    await asyncio.sleep(1.5)  # the end would come 1 s after this key
    kit.room.on_key("9")
    await asyncio.sleep(4)
    assert answers(kit) == ["press_again"] and not kit.task.done()
    kit.engine.stop_seconds = 0.5
    kit.room.leave()
    await asyncio.sleep(0.2)
    kit.room.on_key("9")
    await kit.over()
    assert wishes(app) == [("opt_out:1", "key")]


def test_no_key_number_or_word_is_in_the_logs_or_the_posts(app, caplog):
    @fast
    async def run():
        kit = await talking(app)
        app.always["turns"] = NO_CONNECTION
        await press(kit, "4242#")
        await press(kit, "99", gap=3)
        await asyncio.sleep(8)
        app.always.clear()
        await hang_up(kit)

    with caplog.at_level(logging.DEBUG):
        run()
    text = " ".join(str(record.__dict__) for record in caplog.records if record.name == "voice_service")
    assert "code=post_failed" in text
    for secret in ("4242", "Stop calling", MARKED_NUMBER[3:], "press_again", "digit", "opt_out"):
        assert secret not in text
    assert not any(b"4242" in request.raw for request in app.requests if request.route == "turns")
