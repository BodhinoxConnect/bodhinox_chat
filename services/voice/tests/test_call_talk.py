"""An answered call (design 3.1 steps 8 to 11, 3.6, 3.12, 3.13, 3.16, 4.6 and the failure table of 7)."""

import asyncio
import logging

import pytest
from call_kit import MARKED_NUMBER, Kit, takeover
from fakes import T0, fast, now
from fakes_app import NO_CONNECTION, NO_REPLY, TOKEN, UPLOAD_URL, FakeApp, refuse

from voice_service.app_client import Refused, encode
from voice_service.engine.base import Turn

AI = "You are speaking with the AI assistant of Test Shop."
RECORDED = "This call is being recorded."
GREETING = "How can I help you?"
OPENER = [
    ("say", "notice_ai", AI, False),
    ("say", "notice_recording", RECORDED, False),
    ("say", "greeting", GREETING, True),
]


def loop_time() -> float:
    return asyncio.get_running_loop().time()


async def answered_call(app, **more) -> Kit:
    """A call whose opener and greeting are over (3 s)."""
    kit = Kit(app, **more)
    kit.start()
    await asyncio.sleep(3.5)
    return kit


# ---- the order of 3.1 ----


@fast
async def test_one_call_from_start_to_end(app):
    kit = Kit(app)
    kit.engine.prepare_seconds = 1.0
    kit.start()
    await asyncio.sleep(4.5)
    await kit.engine.caller_says("What are your hours?")
    await kit.engine.model_says("We are open from 9 to 5.")
    kit.room.leave()
    await kit.over()
    routes = [request.route for request in app.requests]
    # Steps 4 and 5 while it rings; step 8 answers; step 9 the opener; step 11 the end.
    assert routes[:2] == ["inbound", "session"]
    assert kit.journal == ["subscribe", "publish", *OPENER, "stop", "delete", "shutdown"]
    assert routes[-5:] == ["finish", "turns", "metrics", "recording-url", "finish"], (
        "saving comes after the room is ended"
    )
    assert app.spoken() == [AI, RECORDED, GREETING, "What are your hours?", "We are open from 9 to 5."]
    assert sorted(app.turns) == [0, 1, 2, 3, 4]
    assert kit.finish == {
        "outcome": "ended", "ended_by": "caller", "reason": "caller_hung_up",
        "answered_at_ms": round((T0 + 1) * 1000), "ended_at_ms": round((T0 + 6.5) * 1000),
        "duration_seconds": 6, "last_seq": 4, "recording": "pending", "engine": "fake",
    }  # fmt: skip
    assert app.finishes[1]["recording"] == "uploaded" and len(app.uploads) == 1
    assert app.metrics[-1]["caller_turns"] == 1 and app.metrics[-1]["agent_turns"] == 4
    assert app.problems == [], "every body fits the contract"
    assert (
        len(kit.call.instance_id) == 22
        and app.bodies("inbound")[0]["agent_instance_id"] == kit.call.instance_id
    )


@fast
async def test_the_clocks_start_at_the_answer_before_the_first_word(app):
    kit = Kit(app)
    kit.engine.prepare_seconds = 2.0
    kit.engine.stuck = True  # the engine never gets a word out
    app.grant["max_call_seconds"] = 60
    kit.start()
    await asyncio.sleep(2.5)
    assert kit.journal == ["subscribe", "publish", ("say", "notice_ai", AI, False)]
    # `answered` went out at once, not with the next batch 3 s later.
    assert app.events["answered"]["at_ms"] == round((T0 + 2) * 1000) and app.times("turns") == [T0 + 2]
    assert app.times("metrics") == [T0 + 2], "the heartbeat starts at the answer"
    assert kit.recorder.started_at == T0 + 2, "time zero of the recording is the answer"
    await kit.over()
    assert loop_time() == pytest.approx(62.0, abs=0.01), "the time limit counts from the answer"
    beats = app.times("metrics")[:3]
    assert [later - earlier for earlier, later in zip(beats, beats[1:], strict=False)] == [25.0, 25.0]


# ---- the opener (3.6) ----


@fast
async def test_fifty_calls_in_a_row_start_with_the_whole_notice_word_for_word():
    notices = [
        ("You are speaking with the AI assistant of Test Shop.", "This call is being recorded."),
        ("आप टेस्ट शॉप के एआई सहायक से बात कर रहे हैं।", "यह कॉल रिकॉर्ड की जा रही है।"),
        ("మీరు టెస్ట్ షాప్ యొక్క ఏఐ సహాయకుడితో మాట్లాడుతున్నారు.", "ఈ కాల్ రికార్డ్ చేయబడుతోంది."),
    ]
    for number in range(50):
        app = FakeApp()
        ai, recorded = notices[number % 3]
        recording, greeting = number % 2 == 0, GREETING if number % 4 < 2 else None
        app.session_reply["notice"] = {"ai_text": ai, "recording_text": recorded}
        app.session_reply["recording"]["enabled"] = recording
        app.session_reply["agent"]["greeting"] = greeting
        kit = Kit(app)
        kit.start()
        await asyncio.sleep(0.1)
        await kit.engine.caller_says("hello hello", seconds=0.5)  # speaking into the notice changes nothing
        await asyncio.sleep(3)
        kit.room.leave()
        await kit.over()
        expected = [("say", "notice_ai", ai, False)]
        if recording:
            expected.append(("say", "notice_recording", recorded, False))
        if greeting:
            expected.append(("say", "greeting", greeting, True))
        said = [entry for entry in kit.journal if isinstance(entry, tuple)]
        assert kit.journal[:2] == ["subscribe", "publish"] and said[: len(expected)] == expected, (
            f"call {number}"
        )
        assert app.spoken()[: len(expected)] == [entry[2] for entry in expected]
        assert (kit.recorder is not None) is recording


@fast
async def test_the_model_gets_the_opener_as_already_said(app):
    kit = await answered_call(app)
    settings = kit.engine.settings
    assert [line.text for line in settings.opener] == [AI, RECORDED, GREETING]
    assert [line.key for line in settings.saved] == ["goodbye", "sorry"], "turned into sound early (3.15)"
    kit.room.leave()
    await kit.over()


# ---- nothing before the notice has finished is kept (3.6) ----


@fast
async def test_words_before_the_notice_has_finished_are_not_kept(app):
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(0.2)
    await kit.engine.caller_says("marked-words during the notice", seconds=0.5)
    await asyncio.sleep(0.8)  # 1.5 s: the notice ends at 2.0
    await kit.engine.caller_says("marked-words across the end of the notice", seconds=1.0)
    await asyncio.sleep(1.0)
    await kit.engine.caller_says("I have a question")
    kit.room.leave()
    await kit.over()
    assert app.spoken() == [AI, RECORDED, GREETING, "I have a question"]
    assert sorted(app.turns) == [0, 1, 2, 3], "a turn that is left out gets no number"
    assert app.metrics[-1]["caller_turns"] == 1, "and is not counted"
    assert kit.recorder.notice_at == T0 + 2.0, "the recording opens for the caller at the same moment"


@fast
async def test_without_recording_the_notice_is_the_ai_text_alone(app):
    app.session_reply["recording"]["enabled"] = False
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(0.2)
    await kit.engine.caller_says("too early", seconds=0.5)
    await asyncio.sleep(0.5)  # 1.2 s: the greeting is being said
    await kit.engine.caller_says("in time", seconds=0.5)
    kit.room.leave()
    await kit.over()
    assert app.spoken() == [AI, "in time"]
    assert kit.recorder is None and [body["recording"] for body in app.finishes] == ["none"]
    assert app.bodies("recording-url") == []


@fast
async def test_a_hang_up_during_the_notice_leaves_no_recording_and_no_caller_turn(app):
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(0.3)
    await kit.engine.caller_says("hello?", seconds=0.5)
    await asyncio.sleep(0.7)  # 1.5 s: inside the recording notice
    kit.room.leave()
    await kit.over()
    assert app.spoken() == [AI], "the agent's own words that were played are stored"
    assert sorted(app.turns) == [0]
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert [body["recording"] for body in app.finishes] == ["none"] and app.uploads == []
    assert kit.finish["answered_at_ms"] == round(T0 * 1000) and kit.finish["duration_seconds"] == 2


@fast
async def test_a_notice_that_does_not_play_to_its_end_ends_the_call_without_a_recording(app):
    kit = Kit(app)
    kit.engine.unheard = {"notice_recording"}
    await kit.run_to_end()
    assert [key for key in kit.said()] == ["notice_ai", "notice_recording"], (
        "no greeting and no talk after it"
    )
    assert kit.result() == ("ended", "provider_error", "service")
    assert kit.recorder.discarded and [body["recording"] for body in app.finishes] == ["none"]
    assert app.turns[1]["interrupted"] is True


# ---- silence (3.12) ----


@fast
async def test_two_silence_prompts_then_a_polite_end(app):
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(8.9)
    assert kit.said() == ["notice_ai", "notice_recording", "greeting"]
    await asyncio.sleep(0.2)  # 6 s after the greeting ended at 3 s
    assert kit.said()[-1] == "still_there"
    await kit.over()
    assert kit.journal[5:] == [
        ("say", "still_there", "Are you still there?", True),
        ("say", "still_there", "Are you still there?", True),
        (
            "say",
            "goodbye_silence",
            "I cannot hear you, so I am ending the call now. Please call again. Goodbye.",
            False,
        ),
        "stop",
        "delete",
        "shutdown",
    ]
    assert kit.result() == ("ended", "silence", "agent")
    # 3 s opener, then three quiet periods of 6 s with a sentence of 1 s after each, and the last word's way.
    assert kit.finish["ended_at_ms"] == round((T0 + 24.5) * 1000)


@fast
async def test_the_callers_speech_sets_the_silence_count_back(app):
    kit = await answered_call(app)
    await asyncio.sleep(13)  # 16.5 s: two prompts were said
    assert kit.said().count("still_there") == 2
    await kit.engine.caller_says("yes, I am here", seconds=1.0)
    await asyncio.sleep(15)  # two more quiet periods
    assert kit.said().count("still_there") == 4 and "goodbye_silence" not in kit.said()
    await kit.over()
    assert kit.result() == ("ended", "silence", "agent")


@fast
async def test_the_silence_clock_waits_while_somebody_speaks_or_a_reply_is_made(app):
    kit = await answered_call(app)
    await asyncio.sleep(4)
    kit.engine.events.replying(True)  # the model thinks for 10 s
    await asyncio.sleep(10)
    assert "still_there" not in kit.said()
    kit.engine.events.replying(False)
    kit.engine.events.activity("agent", True)  # and speaks for 10 s
    await asyncio.sleep(10)
    kit.engine.events.activity("agent", False)
    await asyncio.sleep(5.9)
    assert "still_there" not in kit.said()
    await asyncio.sleep(0.2)
    assert kit.said()[-1] == "still_there", "a whole quiet period after the last sound"
    kit.room.leave()
    await kit.over()


# ---- the time limit (3.13) ----


@fast
async def test_the_time_limit_warns_says_goodbye_and_ends(app):
    app.grant["max_call_seconds"] = 60
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    await asyncio.sleep(36.4)  # 39.9 s
    assert "wrap_up" not in kit.journal
    await asyncio.sleep(0.2)
    assert kit.journal[-1] == "wrap_up", "20 s before the limit: finish the sentence, no new subject"
    await asyncio.sleep(11.8)  # 51.9 s
    assert "goodbye_limit" not in kit.said()
    await asyncio.sleep(0.2)
    assert kit.journal[-1] == (
        "say",
        "goodbye_limit",
        "The time for this call is over. Thank you for calling. Goodbye.",
        False,
    )
    await kit.over()
    assert loop_time() == pytest.approx(60.0, abs=0.01)
    assert kit.result() == ("ended", "max_length", "limit")
    assert kit.finish["duration_seconds"] == 60
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"]


@fast
async def test_a_stuck_engine_still_ends_at_the_limit(app):
    app.grant["max_call_seconds"] = 60
    kit = Kit(app)
    kit.engine.stuck = True
    kit.engine.stop_seconds = 3600  # it does not even stop
    kit.engine.wrap_up = lambda: 1 / 0
    await kit.run_to_end()
    assert kit.result() == ("ended", "max_length", "limit")
    assert kit.finish["ended_at_ms"] == round((T0 + 60) * 1000)
    assert kit.journal[-2:] == ["delete", "shutdown"] and loop_time() < 62


@fast
async def test_the_length_of_the_grant_counts_not_the_one_of_the_session(app):
    app.grant["max_call_seconds"] = 60
    app.session_reply["limits"]["max_call_seconds"] = 900
    kit = Kit(app)
    kit.engine.stuck = True
    await kit.run_to_end()
    assert kit.finish["duration_seconds"] == 60


# ---- end_call (3.16) ----


@fast
async def test_end_call_says_goodbye_by_code_and_then_ends_the_room(app):
    kit = await answered_call(app)
    await kit.engine.caller_says("That is all, thank you. Bye.")
    kit.engine.events.end_requested()
    await kit.over()
    assert kit.journal[5:] == [
        "told",
        ("say", "goodbye", "Thank you for calling. Have a good day.", True),
        "stop",
        "delete",
        "shutdown",
    ]
    assert kit.result() == ("ended", "agent_ended", "agent")
    # 4.5 s, the goodbye of 1 s, 1.5 s in which the caller may still speak, and the last word's way.
    assert kit.finish["ended_at_ms"] == round((T0 + 7.5) * 1000)


@fast
async def test_end_call_is_ignored_before_the_callers_first_stored_turn(app):
    kit = Kit(app)
    kit.start()
    await asyncio.sleep(0.5)
    await kit.engine.caller_says("bye", seconds=0.2)  # during the notice: not stored
    kit.engine.events.end_requested()
    await asyncio.sleep(3)
    kit.engine.events.end_requested()
    await asyncio.sleep(2)
    assert "goodbye" not in kit.said() and not kit.task.done()
    kit.room.leave()
    await kit.over()


@pytest.mark.parametrize("speaks_after", [0.5, 1.9, 2.4])
@fast
async def test_end_call_is_cancelled_when_the_caller_speaks(app, speaks_after):
    kit = await answered_call(app)
    await kit.engine.caller_says("thanks")
    kit.engine.events.end_requested()
    await asyncio.sleep(speaks_after)  # during the goodbye of 1 s, or in the 1.5 s after it
    await kit.engine.caller_says("oh, one more thing")
    await asyncio.sleep(3)
    assert not kit.task.done(), "the talk goes on"
    assert kit.journal.count("delete") == 0
    kit.engine.events.end_requested()  # and a later end_call works again
    await kit.over()
    assert kit.result() == ("ended", "agent_ended", "agent")


@fast
async def test_end_call_ends_when_the_caller_speaks_only_after_the_grace_time(app):
    kit = await answered_call(app)
    await kit.engine.caller_says("thanks")
    kit.engine.events.end_requested()
    await asyncio.sleep(2.6)
    await kit.engine.caller_says("hello?")  # too late: the line is cut
    await kit.over()
    assert kit.journal.count("delete") == 1
    assert kit.result() == ("ended", "agent_ended", "agent")


# ---- Sarvam fails (section 7) ----


@fast
async def test_a_part_that_was_started_again_is_one_event(app):
    kit = await answered_call(app)
    kit.engine.events.problem("stt", False)
    kit.engine.events.problem("llm", False)
    kit.room.leave()
    await kit.over()
    assert {key: (event["kind"], event["code"]) for key, event in app.events.items()} == {
        "answered": ("answered", None),
        "ai_retry:1": ("ai_retry", "stt"),
        "ai_retry:2": ("ai_retry", "llm"),
    }
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_a_failing_model_gets_the_saved_sorry_and_after_three_in_a_row_a_goodbye(app):
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    for _ in range(2):
        kit.engine.events.problem("llm", True)
        await asyncio.sleep(2)
    await kit.engine.model_says("Here I am again.")  # a good reply: the count starts again
    for _ in range(2):
        kit.engine.events.problem("llm", True)
        await asyncio.sleep(2)
    assert kit.said()[3:] == ["sorry"] * 4 and not kit.task.done()
    kit.engine.events.problem("llm", True)
    await kit.over()
    assert kit.journal[-4:] == [
        ("say", "goodbye", "Thank you for calling. Have a good day.", False),
        "stop",
        "delete",
        "shutdown",
    ]
    assert kit.result() == ("ended", "provider_error", "service")
    assert kit.finish["answered_at_ms"] == round(T0 * 1000) and kit.finish["duration_seconds"] is not None
    assert sum(1 for event in app.events.values() if event["kind"] == "backup_used") == 5


@fast
async def test_breaks_in_the_hearing_end_the_call_only_when_it_stays_away(app):
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    for _ in range(2):
        for _ in range(8):  # refused at once each time, for less than 5 s
            kit.engine.events.problem("stt", False)
            await asyncio.sleep(0.5)
        await kit.engine.caller_says("I can be heard again.")  # the count starts again
    assert kit.said() == ["notice_ai", "notice_recording", "greeting"] and not kit.task.done()
    began = loop_time()
    while not kit.task.done():  # it never comes back, and goes on failing during the goodbye
        kit.engine.events.problem("stt", False)
        await asyncio.sleep(0.5)
    assert 5 < loop_time() - began < 9
    await kit.over()
    assert kit.said()[3:] == ["goodbye"], "said once"
    assert kit.result() == ("ended", "provider_error", "service")
    assert sum(event["kind"] == "backup_used" for event in app.events.values()) == 1


@fast
async def test_two_long_waits_for_the_hearing_are_not_enough_and_the_third_ends_the_call(app):
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    for _ in range(2):
        kit.engine.events.problem("stt", False)
        await asyncio.sleep(5.5)
    assert not kit.task.done() and "goodbye" not in kit.said()
    kit.engine.events.problem("stt", False)
    await kit.over()
    assert kit.result() == ("ended", "provider_error", "service")


@fast
async def test_a_break_while_the_caller_speaks_does_not_stop_the_silence_clock_for_good(app):
    kit = await answered_call(app)
    kit.engine.events.activity("caller", True)
    kit.engine.events.problem("stt", False)  # the end of that speech is never reported
    await kit.over()
    assert kit.said()[3:] == ["still_there", "still_there", "goodbye_silence"]
    assert kit.result() == ("ended", "silence", "agent")


@pytest.mark.parametrize("part", ["tts", "stt"])
@fast
async def test_failing_speech_gets_the_saved_goodbye(app, part):
    kit = await answered_call(app)
    kit.engine.events.problem(part, True)
    await kit.over()
    assert kit.said()[3:] == ["goodbye"]
    assert kit.result() == ("ended", "provider_error", "service")
    assert app.events["backup_used:1"]["code"] == part


@fast
async def test_an_engine_that_cannot_start_ends_an_answered_call_as_ended_never_failed(app):
    kit = Kit(app)

    async def broken(room, events):
        raise RuntimeError("marked-words")

    kit.engine.start = broken
    await kit.run_to_end()
    assert kit.result() == ("ended", "provider_error", "service")
    assert kit.finish["answered_at_ms"] == round(T0 * 1000) and kit.finish["duration_seconds"] == 0


@fast
async def test_our_own_error_ends_an_answered_call_as_service_error(app, monkeypatch):
    kit = Kit(app)

    async def broken(*args, **kwargs):
        raise RuntimeError("marked-words")

    monkeypatch.setattr("voice_service.call.play_opener", broken)
    await kit.run_to_end()
    assert kit.result() == ("ended", "service_error", "service")
    assert kit.finish["answered_at_ms"] == round(T0 * 1000) and kit.finish["duration_seconds"] == 0
    assert kit.journal[-2:] == ["delete", "shutdown"]


# ---- the app during the call (4.2 and section 7) ----


@fast
async def test_a_call_that_was_erased_is_hung_up_and_everything_is_dropped(app):
    kit = await answered_call(app)
    app.always["turns"] = refuse(401, "token_invalid")
    await kit.engine.caller_says("marked-words")
    await kit.over()
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"], "the room is ended"
    assert app.finishes == [] and app.uploads == [] and kit.recorder.discarded
    assert [request.route for request in app.requests][-1] == "turns", "nothing is posted after it"
    assert loop_time() < 8


@fast
async def test_the_last_words_that_come_while_the_session_closes_are_stored(app):
    kit = await answered_call(app)
    kit.room.leave()
    await kit.over(save=False)
    kit.engine.events.turn(Turn("caller", "Yes, book it.", now() - 1, now(), "en-IN"))
    await kit.call.save()
    assert app.spoken()[-1] == "Yes, book it." and app.finishes[0]["last_seq"] == 3


@pytest.mark.parametrize("code", ["token_invalid", "token_revoked"])
@fast
async def test_the_last_words_of_a_call_that_is_not_ours_any_more_are_dropped(app, code):
    kit = await answered_call(app)
    app.always["turns"] = refuse(401, code)
    await kit.engine.caller_says("marked-words")
    await kit.over(save=False)
    posted = len(app.requests)
    kit.engine.events.turn(Turn("caller", "marked-words again", now() - 1, now(), "en-IN"))
    await kit.call.save()
    assert len(app.requests) == posted and app.finishes == [] and app.uploads == []


@fast
async def test_when_another_agent_has_the_call_this_one_stops_and_only_leaves(app):
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    app.always["metrics"] = refuse(401, "token_revoked")
    await kit.over()
    assert kit.journal[-2:] == ["stop", "shutdown"] and kit.journal.count("delete") == 0, (
        "deleting cuts the caller off"
    )
    assert kit.journal.count("remove_caller") == 0
    assert app.finishes == [] and kit.recorder.discarded
    assert loop_time() == pytest.approx(25.0, abs=0.01), "noticed at the next heartbeat"


@fast
async def test_an_expired_token_stops_the_posts_but_not_the_call(app):
    kit = await answered_call(app)
    app.always["*"] = refuse(401, "token_expired")
    await kit.engine.caller_says("hello")
    await asyncio.sleep(4)
    posted = len(app.requests)
    assert not kit.task.done()
    await kit.engine.caller_says("hello again")
    await asyncio.sleep(4)
    kit.room.leave()
    await kit.over()
    assert len(app.requests) == posted and app.finishes == []


@fast
async def test_the_module_switched_off_does_not_end_a_running_call(app):
    kit = await answered_call(app)
    app.always["turns"] = refuse(409, "voice_off")
    await kit.engine.caller_says("hello")
    await asyncio.sleep(5)
    assert not kit.task.done()
    del app.always["turns"]
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_the_app_away_for_two_minutes_during_a_call_loses_no_turn(app):
    app.session_reply["limits"]["silence_seconds"] = 100
    kit = await answered_call(app)
    app.always["*"] = NO_CONNECTION
    for number in range(12):
        await kit.engine.caller_says(f"question {number}")
        await kit.engine.model_says(f"answer {number}")
        await asyncio.sleep(8)
    assert not kit.task.done(), "the talk went on"
    del app.always["*"]
    await asyncio.sleep(20)
    kit.room.leave()
    await kit.over()
    assert sorted(app.turns) == list(range(27)) and app.problems == []
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_one_turn_the_app_refuses_costs_only_itself(app):
    kit = await answered_call(app)
    app.refuse_turn = lambda turn: "refused" in turn["content"]
    for text in ("one", "refused words", "three"):
        await kit.engine.caller_says(text, seconds=0.2)
    kit.room.leave()
    await kit.over()
    assert app.spoken() == [AI, RECORDED, GREETING, "one", "three"]


@fast
async def test_storage_down_loses_the_recording_and_keeps_the_transcript(app):
    kit = await answered_call(app)
    await kit.engine.caller_says("hello")
    app.next_upload = [503, 503, 503]
    kit.room.leave()
    await kit.over()
    assert [body["recording"] for body in app.finishes] == ["pending", "failed"]
    assert app.spoken()[-1] == "hello"


# ---- the room cannot be ended (3.16) ----


@fast
async def test_a_room_that_cannot_be_deleted_still_ends_the_job_and_saving_starts(app, caplog):
    caplog.set_level(logging.INFO)
    kit = await answered_call(app)
    kit.room.delete_errors = [RuntimeError("room-marked")] * 4
    kit.room.remove_errors = [RuntimeError("room-marked")] * 1
    kit.room.leave()
    await kit.task
    assert kit.journal[-5:] == ["delete", "delete", "delete", "remove_caller", "shutdown"]
    assert "code=hangup_failed" in caplog.text and "room-marked" not in caplog.text
    app.always["finish"] = NO_CONNECTION  # saving takes a while, and both steps are tried again every 15 s
    asyncio.get_running_loop().call_later(40, app.always.pop, "finish")
    await kit.call.save()
    assert kit.journal[-3:] == ["shutdown", "delete", "delete"], (
        "15 s later the second try of a new round works"
    )
    assert "code=hangup_done" in caplog.text
    assert kit.result() == ("ended", "caller_hung_up", "caller"), (
        "saving started although the room was still there"
    )


# ---- look-up (3.10) ----


@fast
async def test_a_look_up_brings_the_texts_of_the_app(app):
    kit = await answered_call(app)
    assert await kit.engine.events.look_up("When are you open?") == ("Open from 9 to 5.",)
    assert app.bodies("knowledge") == [{"query": "When are you open?", "k": 3}]
    kit.room.leave()
    await kit.over()


@fast
async def test_a_slow_or_partial_look_up_means_not_known_now(app):
    kit = await answered_call(app)
    app.next["knowledge"] = [NO_REPLY]
    started = loop_time()
    assert await kit.engine.events.look_up("marked-words") == ()
    assert loop_time() - started == pytest.approx(2.5, abs=0.01), "the reply never waits longer"
    from fakes_app import Say

    app.next["knowledge"] = [Say(200, {"chunks": ["half an answer"], "partial": True})]
    assert await kit.engine.events.look_up("again") == (), "partial: the app gave up; never 'there is none'"
    kit.room.leave()
    await kit.over()


@fast
async def test_one_look_up_at_a_time_and_ten_a_minute(app):
    kit = await answered_call(app)
    app.next["knowledge"] = [NO_REPLY]
    first = asyncio.create_task(kit.engine.events.look_up("one"))
    await asyncio.sleep(0.1)
    assert await kit.engine.events.look_up("two") == (), "one at a time"
    await first
    for _ in range(9):
        assert await kit.engine.events.look_up("more") != ()
    assert await kit.engine.events.look_up("the eleventh") == ()
    assert len(app.bodies("knowledge")) == 10
    await asyncio.sleep(60)
    assert await kit.engine.events.look_up("a minute later") != ()
    kit.room.leave()
    await kit.over()


# ---- totals (4.5) ----


@fast
async def test_totals_are_whole_values(app):
    from voice_service.engine.base import Usage

    kit = await answered_call(app)
    kit.engine.events.usage(Usage(12.4, 300, 1000, 200, reply_ms=(900, 700, 800, 2000), stop_ms=(300, 400)))
    kit.room.leave()
    await kit.over()
    assert app.metrics[-1] == {
        "caller_turns": 0, "agent_turns": 3, "interruptions": 0, "first_reply_ms": 900, "reply_p50_ms": 800,
        "reply_p95_ms": 2000, "stop_p90_ms": 400, "stt_seconds": 12, "tts_characters": 300,
        "llm_input_tokens": 1000, "llm_output_tokens": 200,
    }  # fmt: skip


# ---- takeover (3.3) ----


@fast
async def test_a_takeover_speaks_the_opener_again_and_goes_on_at_next_seq(app):
    kit = Kit(app)
    takeover(app, answered_ago=30.0, started_ago=40.0, next_seq=7)
    kit.start()
    await asyncio.sleep(4.5)
    await kit.engine.caller_says("I was saying")
    kit.room.leave()
    await kit.over()
    dropped = (
        "say",
        "line_dropped",
        "Sorry, the line dropped for a moment. Please say again what you said.",
        False,
    )
    assert kit.journal[:6] == ["subscribe", "publish", *OPENER[:2], dropped, OPENER[2]]
    assert sorted(app.turns) == [7, 8, 9, 10, 11], "turn numbers go on where the first agent stopped"
    assert kit.finish["answered_at_ms"] == app.started_at_ms + 10_000, "the first answer time is kept"
    assert kit.finish["duration_seconds"] == 36 and kit.finish["last_seq"] == 11
    assert app.bodies("inbound")[0]["attempt"] == 1


@fast
async def test_a_crash_during_the_opener_is_a_takeover_and_the_limit_does_not_start_again(app):
    # The first agent died before its `answered` event arrived: the app knows no answer time, but LiveKit
    # says "active".
    kit = Kit(app)
    takeover(app, answered_ago=None, started_ago=40.0, next_seq=0)
    app.grant["max_call_seconds"] = 60
    app.session_reply["limits"]["silence_seconds"] = 100
    kit.start(**{"sip.callStatus": "active"})
    await asyncio.sleep(0.1)
    assert app.events["answered"]["at_ms"] == app.started_at_ms, (
        "sent at once, with the start as the answer time"
    )
    assert "line_dropped" not in kit.said()
    await kit.over()
    assert "line_dropped" in kit.said()
    assert loop_time() == pytest.approx(20.0, abs=0.01), "60 s from the first answer, of which 40 are over"
    assert kit.result() == ("ended", "max_length", "limit")
    assert kit.finish["answered_at_ms"] == app.started_at_ms and kit.finish["duration_seconds"] == 60
    assert kit.recorder.started_at == app.started_at_ms / 1000, "the missing part of the recording is silence"


@fast
async def test_a_reissued_call_that_still_rings_goes_on_as_a_new_call(app):
    kit = Kit(app)
    takeover(app, answered_ago=None, started_ago=5.0, next_seq=0)
    kit.start()  # sip.callStatus is "ringing"
    await asyncio.sleep(3.5)
    assert "line_dropped" not in kit.said()
    assert app.events["answered"]["at_ms"] == round(T0 * 1000)
    kit.room.leave()
    await kit.over()


# ---- logs (8.3) ----


@fast
async def test_a_whole_call_logs_no_word_number_token_or_address(app, caplog):
    with caplog.at_level(logging.DEBUG):
        kit = Kit(app, log_sip_headers=True)
        kit.room.header_names = ["X-Plivo-CallUUID", "Via", "odd name: +919876543210", "From"]
        kit.start()
        await asyncio.sleep(3.5)
        await kit.engine.caller_says("marked-words of the caller")
        await kit.engine.model_says("marked-words of the agent")
        assert await kit.engine.events.look_up("marked-words question") != ()
        kit.engine.events.problem("llm", True)
        await asyncio.sleep(2)
        kit.room.leave()
        await kit.over()
    text = caplog.text
    for secret in (
        "marked-words",
        MARKED_NUMBER,
        "919876543210",
        TOKEN,
        UPLOAD_URL,
        AI,
        GREETING,
        "id-1@provider.test",
    ):
        assert secret not in text
    assert "names=X-Plivo-CallUUID,Via,From" in text and "code=sip_header_names" in text and "count=1" in text
    assert "call=SCL_test1" in text and "code=answered" in text and "code=call_over" in text


@fast
async def test_header_names_are_not_asked_for_without_the_switch(app, caplog):
    kit = await answered_call(app)
    kit.room.leave()
    await kit.over()
    assert kit.journal.count("sip_header_names") == 0 and "sip_header_names" not in caplog.text


# ---- a broken start, a broken connection, a stopped job ----


@fast
async def test_an_engine_whose_start_hangs_ends_the_call_within_seconds(app):
    kit = Kit(app)

    async def hang(room, events):
        await asyncio.Event().wait()

    kit.engine.start = hang
    await kit.run_to_end()
    assert loop_time() < 7, "the caller is on the line and hears nothing"
    assert kit.result() == ("ended", "provider_error", "service")
    assert kit.journal[-2:] == ["delete", "shutdown"]


@fast
async def test_a_hang_up_counts_while_the_engine_still_starts(app):
    kit = Kit(app)

    async def slow(room, events):
        await asyncio.sleep(4)

    kit.engine.start = slow
    kit.start()
    await asyncio.sleep(1)
    kit.room.leave()
    await kit.over()
    assert loop_time() < 2 and kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_a_main_function_that_livekit_stops_still_saves_the_call(app):
    kit = await answered_call(app)
    await kit.engine.caller_says("What are your hours?")
    kit.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await kit.task
    said = len(kit.said())
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"]
    await kit.call.save()
    assert kit.result() == ("ended", "service_error", "service")
    assert "What are your hours?" in app.spoken() and len(app.uploads) == 1
    await asyncio.sleep(60)
    assert len(kit.said()) == said, "nothing of the call goes on"


@fast
async def test_a_call_that_is_stopped_while_it_rings_is_failed(app):
    kit = Kit(app)
    kit.engine.prepare_seconds = 3
    kit.start()
    await asyncio.sleep(1)
    kit.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await kit.task
    await kit.call.save()
    assert kit.result() == ("failed", "service_error", "service") and not kit.room.answered


@fast
async def test_the_goodbye_at_the_limit_never_cuts_the_notice(app):
    takeover(app, answered_ago=290.0, started_ago=300.0)  # the goodbye is due in the middle of the notice
    kit = Kit(app)
    kit.engine.say_seconds = 3.0
    say, now_said, cuts = kit.engine.say, [], []

    async def one_at_a_time(line, interruptible):
        cuts.extend(f"{line.key} cuts {other}" for other in now_said if not interruptible)
        now_said.append(line.key)
        try:
            return await say(line, interruptible)
        finally:
            now_said.remove(line.key)

    kit.engine.say = one_at_a_time
    await kit.run_to_end(**{"sip.callStatus": "active"})
    assert cuts == [] and kit.said()[:2] == ["notice_ai", "notice_recording"]
    assert kit.result() == ("ended", "max_length", "limit") and kit.finish["duration_seconds"] == 300


@fast
async def test_a_takeover_just_before_the_limit_only_says_goodbye(app):
    takeover(app, answered_ago=294.0, started_ago=300.0)
    kit = Kit(app)
    await kit.run_to_end(**{"sip.callStatus": "active"})
    assert kit.said() == ["goodbye_limit"] and app.uploads == []
    assert kit.result() == ("ended", "max_length", "limit") and kit.finish["duration_seconds"] == 300


@fast
async def test_our_own_lost_connection_is_a_service_error_and_the_line_is_still_cut(app):
    kit = await answered_call(app)
    kit.room.lose_connection()
    await kit.over()
    assert kit.result() == ("ended", "service_error", "service")
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"]


@pytest.mark.parametrize("sign", ["connection lost", "another agent"])
@fast
async def test_an_old_agent_asks_the_app_before_it_ends_a_room_that_may_be_anothers(app, sign):
    kit = await answered_call(app)
    app.always["metrics"] = refuse(401, "token_revoked")
    if sign == "connection lost":
        kit.room.lose_connection()
    else:
        kit.room.other_agent = True
        kit.room.leave()
    await kit.over()
    assert kit.journal[-2:] == ["stop", "shutdown"] and kit.room.count("delete") == 0
    assert app.finishes == [] and kit.recorder.discarded


@fast
async def test_a_token_revoked_after_the_end_was_decided_still_only_leaves(app):
    kit = await answered_call(app)
    kit.engine.stop_seconds = 0.8
    kit.room.leave()
    await asyncio.sleep(0.1)  # the end is decided and the engine is stopping
    app.always["*"] = refuse(401, "token_revoked")
    with pytest.raises(Refused):
        await kit.client.post("metrics", encode(kit.call._queue.totals.payload()))
    await kit.over()
    assert kit.journal[-2:] == ["stop", "shutdown"] and kit.room.count("delete") == 0
    assert app.finishes == []
