"""A call the app wants made (ca3-c, section 8 of the contract): `ready`, then the phone, then the talk."""

import asyncio
import json
import logging
import re
from dataclasses import replace

import pytest
from call_kit import MARKED_NUMBER, WEB, Kit
from fakes import T0, fast, now
from fakes_app import ACTIONS, CLAIM, GOALS, NO_CONNECTION, NO_REPLY, TOKEN, Say, refuse
from test_prompt_voices import SCRIPT, settings
from test_signing import VECTORS

from voice_service import phrases, prompt
from voice_service.engine.base import LANGUAGES, Caller, EngineNotReady
from voice_service.quiet_logs import set_call

OPENING = "I am calling on behalf of Test Shop. Is this a good time to talk?"
PHONE = {"sip.callStatus": "ringing", "sip.phoneNumber": MARKED_NUMBER, "sip.callID": "SCL_marked"}


def dial(app, **more) -> Kit:
    app.grant |= {"direction": "outbound", "purpose": "service"}
    app.session_reply["agent"]["greeting"] = OPENING
    app.session_reply["opt_out"] = "number"
    kit = Kit(app, metadata=WEB, **more)
    kit.start_web(join_after=None)
    return kit


def phone_joins(kit: Kit, status: str = "ringing") -> None:
    kit.room.join(Caller("callee", "sip", {**PHONE, "sip.callStatus": status}))


async def ringing(app, status: str = "ringing") -> Kit:
    kit = dial(app)
    await asyncio.sleep(1)
    phone_joins(kit, status)
    await asyncio.sleep(1)
    return kit


async def talking(app) -> Kit:
    """Picked up, and the notices and the opening are over (3 s)."""
    kit = await ringing(app)
    kit.room.pick_up()
    await asyncio.sleep(3.5)
    return kit


async def unanswered(kit: Kit) -> tuple[str, str, str] | None:
    """The end of a call that nobody answered: the room first, then `finish`, and nothing else."""
    assert kit.task is not None
    await kit.task
    assert "delete" in kit.journal and kit.app.finishes == [], "the room is ended before `finish`"
    await kit.call.save()
    assert not kit.room.answered and kit.said() == [] and kit.recorder is None
    assert not kit.app.turns and "answered" not in kit.app.events
    if body := kit.finish:
        assert body["answered_at_ms"] is None and body["duration_seconds"] is None
        assert (body["last_seq"], body["recording"]) == (-1, "none")
    return kit.result()


# ---- before the phone is picked up ----


@fast
async def test_ready_goes_out_only_when_the_session_and_the_engine_are_ready(app):
    kit = dial(app)
    kit.engine.prepare_seconds = 3
    await asyncio.sleep(2.9)
    assert [request.route for request in app.requests] == ["claim", "session"]
    assert "wait_for_phone" not in kit.journal
    await asyncio.sleep(0.2)
    [body] = app.bodies("turns")
    at = body["events"][0].pop("at_ms")
    wanted = json.loads(json.dumps(VECTORS["outbound_ready"]))
    wanted["events"][0].pop("at_ms")
    assert body == wanted and at == round((T0 + 3) * 1000)
    phone_joins(kit)
    await asyncio.sleep(1)
    kit.room.leave("USER_REJECTED")
    await kit.over()
    assert len(app.bodies("turns")) == 1 and app.bodies("inbound") == [] and app.problems == []


@fast
async def test_nothing_is_heard_or_subscribed_until_the_phone_is_picked_up(app):
    kit = await ringing(app)
    await asyncio.sleep(40)
    assert not kit.room.answered and kit.said() == [] and kit.recorder is None
    assert set(app.events) == {"ready"} and app.metrics == []
    kit.room.pick_up()
    await asyncio.sleep(3.5)
    notice = app.session_reply["notice"]
    assert [entry for entry in kit.journal if entry != "wait_for_phone"] == [
        "subscribe",
        "publish",
        ("say", "notice_ai", notice["ai_text"], False),
        ("say", "notice_recording", notice["recording_text"], False),
        ("say", "greeting", OPENING, True),
    ]
    assert app.events["answered"]["at_ms"] == round((T0 + 42) * 1000) == kit.recorder.started_at * 1000
    kit.room.leave("USER_REJECTED")  # after the answer no reason of LiveKit counts
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.finish["duration_seconds"] == 4 and app.problems == []
    assert kit.journal[-3:] == ["stop", "delete", "shutdown"]


@pytest.mark.parametrize("case", VECTORS["outbound_finish"], ids=lambda case: case["name"])
@fast
async def test_every_end_of_the_contract(app, case):
    if case["phone"] == "never_joined":
        kit = dial(app)
        result = await unanswered(kit)
        assert now() == pytest.approx(T0 + 30, abs=0.1)
    elif case["phone"] in ("dialing", "ringing"):
        kit = await ringing(app, case["phone"])
        kit.room.leave(case["disconnect_reason"])
        result = await unanswered(kit)
        assert now() == pytest.approx(T0 + 2, abs=0.1), "at once"
    elif case["phone"] == "machine":
        kit = await ringing(app)
        kit.engine.machine, kit.engine.machine_seconds = True, 2.5
        kit.room.pick_up()
        await kit.over()
        result = kit.result()
        assert now() == pytest.approx(T0 + 4.5, abs=0.1), "at once"
        assert kit.said() == ["notice_ai", "notice_recording", "greeting"], "no message, no goodbye"
        assert kit.journal[-3:] == ["stop", "delete", "shutdown"]
        assert kit.finish["duration_seconds"] == 2 and kit.finish["answered_at_ms"], "the seconds count"
    else:
        assert case["phone"] == "active"
        kit = await talking(app)
        kit.room.leave(case["disconnect_reason"])
        await kit.over()
        result = kit.result()
    finish = case["finish"]
    assert result == (finish["outcome"], finish["reason"], finish["ended_by"]) and app.problems == []


@pytest.mark.parametrize(
    "states, reason, end",
    [
        (["dialing"], "SIP_TRUNK_FAILURE", ("failed", "dial_failed", "service")),
        (["dialing", "ringing"], "SIP_TRUNK_FAILURE", ("failed", "service_error", "service")),
        (["dialing", "ringing", "hangup"], "SIP_TRUNK_FAILURE", ("failed", "service_error", "service")),
        (["dialing", "active"], "SIP_TRUNK_FAILURE", ("failed", "service_error", "service")),
        (["dialing"], "USER_REJECTED", ("not_answered", "busy", "caller")),
        (["dialing", "ringing"], "USER_REJECTED", ("not_answered", "busy", "caller")),
        (["ringing", "active", "hangup"], "USER_REJECTED", ("failed", "service_error", "service")),
        (["ringing", "active"], "USER_UNAVAILABLE", ("failed", "service_error", "service")),
    ],
)
@fast
async def test_what_the_phone_did_before_it_left_counts(app, states, reason, end, caplog):
    kit = await ringing(app, states[0])
    kit.room.states.update(states)  # active for a moment, and gone before the call saw it
    kit.room.leave(reason)
    assert await unanswered(kit) == end
    assert "code=phone_left_early" in caplog.text and f"status={reason.lower()}" in caplog.text


@pytest.mark.parametrize("talked", [False, True])
@fast
async def test_a_room_that_could_not_be_ended_is_ended_before_finish(app, talked):
    kit = await (talking if talked else ringing)(app)
    kit.room.delete_errors, kit.room.remove_errors = [RuntimeError()] * 3, [RuntimeError()]
    kit.room.leave("USER_REJECTED")
    await kit.task
    left = now()
    assert kit.journal[-5:] == ["delete", "delete", "delete", "remove_caller", "shutdown"]
    saving = asyncio.create_task(kit.call.save())
    await asyncio.sleep(1.9)
    assert app.finishes == [] and kit.journal[-1] == "shutdown"
    await saving
    assert kit.journal[-1] == "delete" and len(app.finishes) >= 1 and now() < left + 5


@fast
async def test_a_room_that_can_never_be_ended_holds_finish_back_for_40_seconds_at_most(app):
    kit = await ringing(app)
    kit.room.delete_errors, kit.room.remove_errors = [RuntimeError()] * 99, [RuntimeError()] * 99
    kit.room.leave("USER_REJECTED")
    await kit.task
    left = now()
    saving = asyncio.create_task(kit.call.save())
    await asyncio.sleep(39.9)
    assert app.finishes == []
    await saving
    assert kit.result() == ("not_answered", "busy", "caller") and now() == pytest.approx(left + 40, abs=1)


@fast
async def test_a_phone_that_rings_for_60_seconds_is_not_guessed_about(app):
    kit = dial(app)
    await asyncio.sleep(29)
    phone_joins(kit)
    assert await unanswered(kit) == ("failed", "service_error", "service")
    assert now() == pytest.approx(T0 + 89, abs=0.1), "60 s from the moment the phone joined"


@pytest.mark.parametrize("joined", [False, True])
@fast
async def test_our_own_lost_connection_is_a_fault_and_the_room_is_still_ended(app, joined):
    kit = dial(app)
    await asyncio.sleep(1)
    if joined:
        phone_joins(kit)
        await asyncio.sleep(1)
        kit.room.reason = "USER_REJECTED"
    kit.room.lose_connection()
    assert await unanswered(kit) == ("failed", "service_error", "service")


@pytest.mark.parametrize("prepare_seconds", [0.0, 3.0])  # after and before `ready`
@fast
async def test_the_app_ends_the_room_before_a_phone_came(app, prepare_seconds):
    kit = dial(app)
    kit.engine.prepare_seconds = prepare_seconds
    await asyncio.sleep(1)
    kit.room.leave()
    assert await unanswered(kit) == ("failed", "not_dialled", "service")
    assert len(app.bodies("turns")) == (0 if prepare_seconds else 1)


@fast
async def test_a_job_that_is_stopped_while_the_phone_rings_ends_the_room(app):
    kit = await ringing(app)
    kit.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await kit.task
    await kit.call.save()
    assert kit.result() == ("failed", "service_error", "service") and "delete" in kit.journal


@fast
async def test_a_person_who_picks_up_and_hangs_up_at_the_same_moment_has_answered(app):
    kit = await ringing(app)
    kit.room.pick_up()
    kit.room.leave("CLIENT_INITIATED")
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert (kit.finish["answered_at_ms"], kit.finish["duration_seconds"]) == (round((T0 + 2) * 1000), 0)
    assert "delete" in kit.journal and app.problems == []


# ---- no `ready`, so nobody is phoned ----


@pytest.mark.parametrize(
    "broken, end",
    [
        ("engine", ("failed", "provider_error", "service")),
        ("engine slow", ("failed", "provider_error", "service")),
        ("session", ("not_answered", "session_refused", "service")),
        ("session silent", ("failed", "service_error", "service")),
    ],
)
@fast
async def test_without_a_ready_agent_there_is_no_ready_event(app, broken, end):
    if broken.startswith("session"):
        app.always["session"] = refuse(409, "voice_off") if broken == "session" else NO_CONNECTION
    kit = dial(app)
    if broken == "engine":
        kit.engine.prepare_error = EngineNotReady()
    if broken == "engine slow":
        kit.engine.prepare_seconds = 60
    assert await unanswered(kit) == end
    assert app.bodies("turns") == [] and now() < T0 + 15


@pytest.mark.parametrize("direction", ["sideways", "", "Outbound"])
@fast
async def test_a_direction_nobody_knows_ends_the_room_without_a_finish(app, direction):
    app.grant["direction"] = direction
    kit = Kit(app, metadata=WEB)
    kit.start_web(join_after=None)
    await kit.over()
    assert [request.route for request in app.requests] == ["claim"]
    assert kit.journal == ["stop", "delete", "shutdown"]


@fast
async def test_a_browser_test_never_says_ready(app):
    app.grant["channel"] = "web_test"
    kit = Kit(app, metadata=WEB)
    kit.start_web()
    await asyncio.sleep(5)
    kit.room.leave()
    await kit.over()
    assert "ready" not in app.events and "wait_for_phone" not in kit.journal


# ---- the reply to `ready` ----


@pytest.mark.parametrize("code, finishes", [((409, "call_closed"), 1), ((401, "token_invalid"), 0)])
@fast
async def test_a_no_to_the_first_ready_ends_the_call_at_once(app, code, finishes):
    app.always["turns"] = refuse(*code)
    kit = dial(app)
    result = await unanswered(kit)
    assert result == (("failed", "not_dialled", "service") if finishes else None)
    assert now() < T0 + 1 and len(app.bodies("turns")) == 1


@fast
async def test_a_no_after_an_unclear_try_waits_for_the_phone(app):
    app.next["turns"] = [refuse(503, "unavailable"), refuse(409, "call_closed")]
    kit = dial(app)
    await asyncio.sleep(25)
    assert len(app.bodies("turns")) == 2 and not kit.task.done()
    phone_joins(kit)
    kit.room.pick_up()
    await asyncio.sleep(1)
    assert kit.room.answered
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@pytest.mark.parametrize("lost", [NO_REPLY, NO_CONNECTION, Say(500), refuse(429, "rate_limited", "1")])
@fast
async def test_ready_is_tried_for_10_seconds_with_one_key_and_then_the_phone_gets_30(app, lost):
    app.always["turns"] = lost
    kit = dial(app)
    await asyncio.sleep(11)
    sent = app.bodies("turns")
    assert (len(sent) > 1 or lost == NO_CONNECTION) and all(body == sent[0] for body in sent)
    app.always.clear()
    assert await unanswered(kit) == ("failed", "not_dialled", "service")
    assert T0 + 30 < now() <= T0 + 40.1 and app.bodies("turns") == sent


@fast
async def test_a_phone_that_comes_before_the_reply_is_answered_at_once(app):
    app.next["turns"] = [NO_REPLY]
    kit = dial(app)
    await asyncio.sleep(1)
    phone_joins(kit)
    kit.room.pick_up()
    await asyncio.sleep(0.1)
    assert kit.room.answered and app.events["answered"]["at_ms"] == round((T0 + 1) * 1000)
    kit.room.leave()
    await kit.over()
    assert [body["events"][0]["key"] for body in app.bodies("turns")][:2] == ["ready", "answered"]


# ---- who answered: a person, a machine, or nobody knows ----


@pytest.mark.parametrize(
    "found, seconds",
    [(False, 2.0), (RuntimeError("marked-words"), 2.0), (True, 27.1), (True, 600.0)],
    ids=["person or unsure", "broken", "too late", "stuck"],
)
@fast
async def test_who_is_not_surely_a_machine_is_a_person(app, found, seconds, caplog):
    kit = await ringing(app)
    kit.engine.machine, kit.engine.machine_seconds = found, seconds
    kit.room.pick_up()
    await asyncio.sleep(3.5)
    assert kit.said() == ["notice_ai", "notice_recording", "greeting"], "nobody waits for the detection"
    await kit.engine.caller_says("Yes, go on.")  # one turn alone does not prove a person
    for _ in range(5):
        await asyncio.sleep(5)
        await kit.engine.model_says("Your order is ready.")
    assert not kit.task.done() and kit.engine.detections[0] == "began"
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller") and app.problems == []
    assert ("machine_detection_failed" in caplog.text) is (found is not False)


async def called_a_machine(app, seconds: float) -> Kit:
    """The detection says "machine" so long after the pick-up. The opening is over now."""
    kit = await ringing(app)
    kit.engine.machine, kit.engine.machine_seconds = True, seconds
    kit.room.pick_up()
    await asyncio.sleep(3.5)
    return kit


@fast
async def test_a_person_who_says_not_now_is_no_machine(app, caplog):
    caplog.set_level(logging.INFO)
    kit = await called_a_machine(app, 5.0)
    await kit.engine.caller_says("Not now, bye.")
    kit.engine.events.end_requested()  # at 4.5 s; our goodbye takes 1 s
    await kit.over()
    assert kit.result() == ("ended", "agent_ended", "agent") and "code=machine_ignored" in caplog.text
    assert "Thank you for your time. Have a good day." in app.spoken()


@fast
async def test_a_person_who_wants_no_more_calls_is_no_machine(app, caplog):
    caplog.set_level(logging.INFO)
    kit = await called_a_machine(app, 4.0)
    kit.engine.events.stop_calls()
    await asyncio.sleep(3)
    assert "on_the_list" in kit.said() and not kit.task.done() and "code=machine_ignored" in caplog.text
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller") and "opt_out:1" in app.events


@pytest.mark.parametrize("turns", [1, 2, 3])
@fast
async def test_a_person_who_has_talked_with_us_is_no_machine(app, turns):
    kit = await called_a_machine(app, 24.0)
    for number in range(4):
        await (kit.engine.caller_says if number < turns else kit.engine.model_says)("Yes, go on.")
        await asyncio.sleep(4)
    assert now() < T0 + 26
    if turns == 1:  # a greeting that ended after our notice
        await kit.over()
        assert kit.result() == ("ended", "voicemail", "agent")
        return
    await asyncio.sleep(2)
    assert not kit.task.done()
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")


@fast
async def test_a_person_who_hangs_up_during_the_detection_has_hung_up(app):
    kit = await ringing(app)
    kit.engine.machine, kit.engine.machine_seconds = True, 5.0
    kit.room.pick_up()
    await asyncio.sleep(4)
    kit.room.leave()
    await kit.over()
    assert kit.result() == ("ended", "caller_hung_up", "caller")
    assert kit.engine.detections == ["began", "cancelled"]


@pytest.mark.parametrize("call", ["in", "browser", "switched off", "unanswered"])
@fast
async def test_the_detection_runs_only_on_an_answered_call_that_we_made(app, call):
    if call == "switched off":
        kit = dial(app, detect_machines=False)
        phone_joins(kit)
        kit.room.pick_up()
    elif call == "unanswered":
        kit = await ringing(app)
    else:
        kit = Kit(app, metadata=WEB if call == "browser" else None)
        kit.start() if call == "in" else kit.start_web()
    kit.engine.machine = True
    await asyncio.sleep(6)
    assert not kit.task.done() and kit.engine.detections == []
    assert kit.room.answered is (call != "unanswered")
    kit.room.leave("USER_REJECTED")
    await kit.over()


# ---- the talk ----


@fast
async def test_the_goodbyes_fit_a_call_that_we_made(app):
    kit = await talking(app)
    await asyncio.sleep(60)
    await kit.over()
    assert kit.result() == ("ended", "silence", "agent")
    assert kit.journal[-4][2] == "I cannot hear you, so I am ending the call now. Goodbye."


@fast
async def test_the_model_ends_the_call_with_our_thanks_for_the_time(app):
    kit = await talking(app)
    assert [line.text for line in kit.engine.settings.saved][0].startswith("Thank you for your time.")
    await kit.engine.caller_says("No, thank you.")
    kit.engine.events.end_requested()
    await kit.over()
    assert kit.result() == ("ended", "agent_ended", "agent")
    assert "Thank you for your time. Have a good day." in app.spoken()


@pytest.mark.parametrize("way", ["voice", "key"])
@fast
async def test_no_more_calls_works_as_on_a_call_in(app, way):
    kit = await talking(app)
    if way == "voice":
        kit.engine.events.stop_calls()
    else:
        kit.room.on_key("9")
        await asyncio.sleep(3)
        kit.room.on_key("9")
    await asyncio.sleep(3)
    assert app.events["opt_out:1"]["code"] == way and "on_the_list" in kit.said()
    kit.room.leave()
    await kit.over()
    assert app.problems == []


def test_a_lost_wish_is_logged_with_the_id_of_the_call(app, caplog):
    @fast
    async def run():
        app.grant["call_id"] = VECTORS["claim_reply"]["call_id"]
        kit = await talking(app)
        app.always["turns"] = refuse(422, "invalid")
        kit.engine.events.stop_calls()
        await asyncio.sleep(3)
        kit.room.leave()
        await kit.over()

    set_call(None)
    run()
    [lost] = [line for line in caplog.messages if "code=opt_out_lost" in line]
    assert f"call={VECTORS['claim_reply']['call_id']} " in lost


def test_every_outbound_sentence_exists_and_thanks_nobody_for_calling():
    assert set(phrases.OUTBOUND) == {phrases.GOODBYE, phrases.GOODBYE_LIMIT, phrases.GOODBYE_SILENCE}
    for key in phrases.OUTBOUND:
        for language in LANGUAGES:
            line = phrases.phrase(key, language, "female", outbound=True)
            assert line.key == key and line.text != phrases.phrase(key, language, "female").text
            for script in SCRIPT:
                found = re.search(SCRIPT[script], line.text) is not None
                assert found == (script == language)
    for wrong in ("for calling", "call again", "कॉल करने के लिए", "दोबारा कॉल", "కాల్ చేసినందుకు", "మళ్ళీ కాల్"):
        assert wrong not in str(phrases.OUTBOUND)
    silence = [
        phrases.phrase(phrases.GOODBYE_SILENCE, "hi-IN", g, outbound=True).text for g in ("female", "male")
    ]
    assert "कर रही हूँ" in silence[0] and "कर रहा हूँ" in silence[1]


def test_the_model_knows_who_phoned_whom():
    call_in = settings(capture_goals=GOALS)
    ours, theirs = (prompt.build_prompt(c, "female") for c in (replace(call_in, outbound=True), call_in))
    assert "The business has phoned this person" in ours and "never insist" in ours
    assert "A person has called in" not in ours and "what the caller called for" not in ours
    assert "or that they need nothing more. Do not say" in theirs
    assert "when they say that it is not a good time or that they are not interested. Do not say" in ours
    assert "not a good time" not in theirs
    assert "A person has called in" in theirs and "has phoned this person" not in theirs


@fast
async def test_no_number_token_or_identity_is_logged(app, caplog, monkeypatch):
    # The records as they were made: quiet_logs() cleans them later, in whichever test runs it first.
    raw: list[str] = []
    handle = logging.Logger.handle

    def keep(logger: logging.Logger, record: logging.LogRecord) -> None:
        raw.append(f"{record.getMessage()} {record.__dict__}")
        handle(logger, record)

    monkeypatch.setattr(logging.Logger, "handle", keep)
    with caplog.at_level(logging.DEBUG):
        logging.getLogger("voice_service.call").debug("%s", "marked-canary")
        kit = await ringing(app)
        kit.room.leave("USER_REJECTED")
        await kit.over()
        app.always["turns"] = refuse(409, "call_closed")
        await dial(app).over()
    text = "\n".join(raw)
    assert "marked-canary" in text, "this test sees a plain logging call"
    assert "code=phone_left_early" in text and "code=not_dialled" in text
    for secret in (MARKED_NUMBER, MARKED_NUMBER[1:], TOKEN, CLAIM, "callee", "SCL_marked", OPENING):
        assert secret not in text


@fast
async def test_after_an_action_nobody_whom_we_phoned_is_asked_to_call_again(app):
    app.session_reply["actions"] = ACTIONS
    app.action_results["create_task"] = {"code": "created", "data": {"staff_can_reply": False}}
    kit = await talking(app)
    acted = await kit.engine.events.act("create_task", {"title": "Marked task"})
    assert "was noted for the team" in acted.text and "call again" not in acted.text
    kit.room.leave()
    await kit.over()
