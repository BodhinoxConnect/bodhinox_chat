import asyncio
import time
import traceback
from datetime import date

import pytest
from fakes import T0, fast, now
from fakes_app import CLAIM, GOALS, MEMORY, NO_CONNECTION, NO_REPLY, SECRET, TOKEN, WORDS, Say, refuse
from test_signing import VECTORS

from voice_service import signing
from voice_service.app_client import AppClient, NoReply, Refused, _session_info, encode
from voice_service.engine.base import EarlierCall, Goal, Word
from voice_service.queue import Totals

SIP = {
    "livekit_call_id": "SCL_test",
    "provider_call_id": "abc@test",
    "trunk_id": "ST_test",
    "dialled_number": "+910000000000",
    "caller_number": None,
}
INSTANCE = signing.new_nonce()
TOTALS = Totals().payload()
VALID = {
    "metrics": TOTALS,
    "turns": {
        "turns": [],
        "events": [{"key": "answered", "kind": "answered", "code": None, "value_ms": None, "at_ms": 5}],
    },
    "finish": {
        "outcome": "not_answered",
        "ended_by": "service",
        "reason": "not_answered",
        "answered_at_ms": None,
        "ended_at_ms": 5,
        "duration_seconds": None,
        "last_seq": -1,
        "recording": "none",
    },
}


async def granted(app) -> AppClient:
    client = app.client()
    await client.inbound(SIP, INSTANCE)
    app.requests.clear()
    return client


# ---- inbound ----


@fast
async def test_inbound_gives_the_grant_and_later_posts_carry_its_token(app):
    app.reissued = {"reissued": True, "answered_at_ms": 5, "next_seq": 7}
    client = app.client()
    grant = await client.inbound(SIP, INSTANCE)
    assert (grant.reissued, grant.answered_at_ms, grant.next_seq, grant.max_call_seconds) == (True, 5, 7, 300)
    assert TOKEN not in repr(grant)
    await client.session()
    assert app.requests[0].headers.get("Authorization") is None
    assert app.requests[1].headers["Authorization"] == f"Bearer {TOKEN}"
    assert app.problems == []


@fast
async def test_inbound_same_instance_and_a_higher_attempt_on_every_try(app):
    app.next["inbound"] = [NO_REPLY, refuse(503, "busy")]
    await app.client().inbound(SIP, INSTANCE)
    bodies = app.bodies("inbound")
    assert [body["attempt"] for body in bodies] == [1, 2, 3]
    assert {body["agent_instance_id"] for body in bodies} == {INSTANCE}
    signatures = [request.headers[signing.SIGNATURE_HEADER] for request in app.requests]
    assert len({s.split(",n=")[1][:22] for s in signatures}) == 3
    assert signatures[0].split(",")[0] != signatures[1].split(",")[0]  # a new time as well
    assert app.problems == []


@fast
async def test_inbound_drops_a_late_reply_of_an_older_try(app):
    late = {"token": "bvt_" + "Z" * 43}
    app.next["inbound"] = [Say(200, late, after=2.6)]
    client = app.client()
    grant = await client.inbound(SIP, INSTANCE)
    await asyncio.sleep(5)
    assert grant.token == TOKEN
    await client.session()
    assert app.problems == []


@fast
async def test_inbound_gives_up_after_three_tries_within_8_seconds(app):
    app.always["inbound"] = NO_REPLY
    start = now()
    with pytest.raises(NoReply):
        await app.client().inbound(SIP, INSTANCE)
    assert len(app.requests) == 3
    assert 7.5 <= now() - start <= 8


@fast
async def test_inbound_honours_retry_after_but_never_waits_past_the_limit(app):
    app.next["inbound"] = [refuse(429, "rate_limited", "3")]
    await app.client().inbound(SIP, INSTANCE)
    assert app.times("inbound")[1] - app.times("inbound")[0] == pytest.approx(3)
    app.next["inbound"] = [refuse(429, "rate_limited", "9")]
    start = now()
    with pytest.raises(NoReply) as caught:
        await app.client().inbound(SIP, INSTANCE)
    assert caught.value.code == "rate_limited" and now() == start


@pytest.mark.parametrize(
    "code", ["line_unknown", "voice_off", "line_paused", "workspace_busy", "stale_attempt", "call_closed"]
)
def test_inbound_a_no_is_final(app, code):
    @fast
    async def run():
        app.next["inbound"] = [refuse(409, code)]
        with pytest.raises(Refused) as caught:
            await app.client().inbound(SIP, INSTANCE)
        assert (caught.value.code, caught.value.status) == (code, 409)
        assert len(app.requests) == 1

    run()


@pytest.mark.parametrize("data", [{}, [], None, {"token": "short"}, {"token": TOKEN, "expires_at_ms": "5"}])
def test_an_unreadable_grant_is_no_grant(app, data):
    @fast
    async def run():
        app.always["inbound"] = Say(200, data)
        client = app.client()
        with pytest.raises(NoReply):
            await client.inbound(SIP, INSTANCE)
        with pytest.raises(Refused):
            await client.session()
        assert app.bodies("session") == []

    run()


@fast
async def test_a_wrong_clock_is_logged(app, caplog):
    client = AppClient("https://app.test", SECRET, transport=app.transport, clock=lambda: T0 + 500)
    with pytest.raises(Refused) as caught:
        await client.inbound(SIP, INSTANCE)
    assert caught.value.code == "stale"
    assert "clock_wrong" in caplog.text


# ---- claim ----


@fast
async def test_claim_returns_time_zero(app):
    app.grant["channel"] = "web_test"
    grant = await app.client().claim(CLAIM)
    assert (grant.channel, grant.started_at_ms, grant.reissued) == ("web_test", app.started_at_ms, False)
    assert app.problems == []


@fast
async def test_the_claim_reply_of_the_vectors_is_read(app):
    reply = VECTORS["claim_reply"]
    app.next["claim"] = [Say(200, reply)]
    grant = await app.client().claim(CLAIM)
    assert (grant.call_id, grant.direction, grant.purpose) == (reply["call_id"], "outbound", "service")


@pytest.mark.parametrize(
    "more",
    [{}, {"call_id": None}, {"call_id": 7}, {"call_id": "SCL_1"}, {"call_id": "5b1d9a52-7a55-4e0e-9b39"}],
    ids=str,
)
@fast
async def test_a_missing_or_malformed_call_id_is_ignored(app, more):
    app.grant |= more
    assert (await app.client().claim(CLAIM)).call_id is None


@pytest.mark.parametrize(
    "plan", [NO_REPLY, NO_CONNECTION, refuse(409, "claim_used"), Say(200, None), refuse(408, "body_timeout")]
)
def test_claim_is_not_sent_again(app, plan):
    @fast
    async def run():
        app.next["claim"] = [plan]
        start = now()
        with pytest.raises((NoReply, Refused)):
            await app.client().claim(CLAIM)
        await asyncio.sleep(30)
        assert len(app.requests) <= 1
        assert now() - start <= 38

    run()


@fast
async def test_claim_is_tried_again_only_after_a_received_429_or_5xx(app):
    app.next["claim"] = [refuse(503, "busy"), refuse(429, "rate_limited", "2")]
    await app.client().claim(CLAIM)
    assert len(app.requests) == 3
    app.always["claim"] = refuse(503, "busy", "3")
    start = now()
    with pytest.raises(NoReply):
        await app.client().claim(CLAIM)
    assert now() - start <= 8


# ---- session ----


@fast
async def test_a_short_restart_of_the_app_does_not_lose_the_call(app):
    """Quick failures, for 2.5 s: the few tries are spread over the time each step has."""
    down_until = now() + 2.5
    client = app.client()
    send = client._transport

    async def restarting(path, headers, body):
        if now() < down_until:
            raise ConnectionRefusedError
        return await send(path, headers, body)

    client._transport = restarting
    await client.inbound(SIP, INSTANCE)
    down_until = now() + 2.5
    await client.session()
    assert now() - down_until <= 1.5


@fast
async def test_claim_outlasts_a_short_time_of_503(app):
    app.next["claim"] = [refuse(503, "busy")] * 3
    await app.client().claim(CLAIM)
    assert app.times("claim")[-1] - app.times("claim")[0] >= 3


@fast
async def test_session_is_read_into_types(app):
    info = await (await granted(app)).session()
    assert info.ai_text == app.session_reply["notice"]["ai_text"]
    assert (info.speed, info.silence_seconds, info.recording_enabled) == (1.0, 6.0, True)
    assert info.switch_languages == ("hi-IN", "te-IN")
    assert "Shop" not in repr(info) and "Open from" not in repr(info)


@fast
async def test_session_ignores_unknown_reply_fields(app):
    app.session_reply["later"] = 1
    app.session_reply["agent"]["later"] = 1
    await (await granted(app)).session()


@fast
async def test_memory_and_goals_are_read_and_never_shown_by_repr(app):
    app.session_reply |= {"memory": MEMORY, "capture_goals": GOALS}
    info = await (await granted(app)).session()
    assert info.earlier_calls[0] == EarlierCall("2026-01-01", "booking", "Marked earlier wish: a haircut.")
    assert [call.date for call in info.earlier_calls] == ["2026-01-01", "2025-12-20"]
    assert info.goals == (
        Goal("name", "Name"),
        Goal("number", "Class"),
        Goal("choice", "Course", ("Maths", "Music")),
        Goal("date", "Joining date"),
    )
    assert "Marked" not in repr(info) and "Marked" not in repr(info.earlier_calls)


@pytest.mark.parametrize("reply", [{}, {"memory": None, "capture_goals": None}])
def test_an_app_without_memory_and_goals_gives_none_and_no_warning(app, caplog, reply):
    @fast
    async def run():
        app.session_reply |= reply
        info = await (await granted(app)).session()
        assert info.earlier_calls == info.goals == ()

    run()
    assert "unreadable" not in caplog.text


@pytest.mark.parametrize("wrong", [1, "Marked text", {}, ["Marked text"], [None], [{"date": "Marked"}]])
def test_unreadable_memory_or_goals_never_cost_the_call_and_are_not_logged(app, caplog, wrong):
    @fast
    async def run():
        client = await granted(app)
        for memory in (wrong, {"earlier_calls": wrong}):
            app.session_reply |= {"memory": memory, "capture_goals": wrong}
            info = await client.session()
            assert info.earlier_calls == info.goals == ()

    run()
    assert "code=memory_unreadable" in caplog.text and "Marked" not in caplog.text


@fast
async def test_one_bad_entry_costs_only_itself_and_what_is_too_long_is_cut(app):
    call = {"date": "2026-01-01", "outcome": "other", "summary": "x" * 501}
    goal = {"kind": "choice", "label": "y" * 61, "choices": ["z" * 101]}
    app.session_reply |= {
        "memory": {"earlier_calls": [{**call, "summary": 1}, call, call, call]},
        "capture_goals": [{**goal, "choices": [1]}, {**goal, "choices": "Marked"}, *[goal] * 21],
    }
    info = await (await granted(app)).session()
    assert [len(one.summary) for one in info.earlier_calls] == [500, 500]
    assert len(info.goals) == 20 and info.goals[0] == Goal("choice", "y" * 60, ("z" * 100,))


@pytest.mark.parametrize("sent", ["number", "hidden", None])
def test_opt_out_is_read(app, caplog, sent):
    assert _session_info({**app.session_reply, "opt_out": sent}).opt_out == sent
    assert _session_info(app.session_reply).opt_out is None and caplog.text == ""


@pytest.mark.parametrize("wrong", ["", "Marked", True, 1, ["number"], {}])
def test_an_unreadable_opt_out_is_none(app, caplog, wrong):
    assert _session_info({**app.session_reply, "opt_out": wrong}).opt_out is None
    assert "code=opt_out_unreadable" in caplog.text and "Marked" not in caplog.text


@pytest.mark.parametrize("sent, read", [("2026-01-02", date(2026, 1, 2)), (None, None)])
def test_today_is_read(app, caplog, sent, read):
    assert _session_info({**app.session_reply, "today": sent}).today == read
    assert _session_info(app.session_reply).today is None and caplog.text == ""


@pytest.mark.parametrize("wrong", ["", "20260102", "2026-02-30", "2026-W01-5", "Marked", 1, ["2026-01-02"]])
def test_an_unreadable_today_is_none(app, caplog, wrong):
    assert _session_info({**app.session_reply, "today": wrong}).today is None
    assert "code=today_unreadable" in caplog.text and "Marked" not in caplog.text


def test_goals_that_are_too_big_together_lose_choices_first_and_then_the_last_goals(app):
    def read(goals):
        return _session_info({**app.session_reply, "capture_goals": goals}).goals

    choices = ["అ" * 100] * 51  # 300 bytes each
    small = {"kind": "choice", "label": "Course", "choices": choices[:20]}
    assert [len(goal.choices or ()) for goal in read([small, small])] == [20, 0]
    assert len(read([{**small, "choices": ["z"] * 51}])[0].choices) == 50
    assert read([{**small, "choices": choices}])[0].choices is None
    big = {"kind": "k" * 5000, "label": "One", "choices": None}
    assert [goal.label for goal in read([big, {**big, "label": "Two"}])] == ["One"]


@fast
async def test_the_words_of_the_workspace_are_read_and_never_shown_by_repr(app):
    app.session_reply["words"] = WORDS
    info = await (await granted(app)).session()
    assert info.words == (Word("Asha Traders", WORDS[0]["say"]), Word("Marked Mart", {}))
    assert "Marked" not in repr(info)


@pytest.mark.parametrize("reply", [{}, {"words": None}, {"words": []}])
def test_an_app_without_words_gives_none_and_no_warning(app, caplog, reply):
    assert _session_info({**app.session_reply, **reply}).words == () and caplog.text == ""


@pytest.mark.parametrize("wrong", [1, "Marked", {"word": "Marked"}, [None], ["Marked"], [[]]])
def test_unreadable_words_never_cost_the_call_and_are_not_logged(app, caplog, wrong):
    assert _session_info({**app.session_reply, "words": wrong}).words == ()
    assert "code=words_unreadable" in caplog.text and "Marked" not in caplog.text


@pytest.mark.parametrize(
    "bad",
    [
        {"word": "Marked"},
        {"word": 1, "say": {}},
        {"word": " ", "say": {}},
        {"word": "500081", "say": {}},
        {"word": "M" * 41, "say": {}},
        {"word": "Marked\nMart", "say": {}},
        {"word": "Marked", "say": []},
        {"word": "Marked", "say": {"hi-IN": 1}},
        {"word": "Marked", "say": {"hi-IN": ""}},
        {"word": "Marked", "say": {"hi-IN": "क" * 61}},
        {"word": "Marked", "say": {"en-IN": "Mark 5"}},
        {"word": "Marked", "say": {"en-IN": "Mark, it"}},
        {"word": "Marked", "say": {"en-IN": "Mark\nit"}},
    ],
)
def test_one_bad_word_costs_only_itself(app, caplog, bad):
    good = {"word": "లైన్\u200cమార్ట్", "say": {"te-IN": "లైన్\u200cమార్ట్", "ta-IN": "5"}}
    info = _session_info({**app.session_reply, "words": [bad, *[good] * 31]})
    assert info.words == (Word(good["word"], {"te-IN": good["say"]["te-IN"]}),) * 29
    assert "code=words_unreadable" in caplog.text and "Marked" not in caplog.text


@pytest.mark.parametrize(
    "word",
    ["112", "Call 112", "Dial ११२", "AI", "a.i.", "Human", "the assistant", "ROBOT", "recorded",
     "एआई", "सहायक",
     "रिकॉर्ड", "ఏఐ", "సహాయకుడు", "రికార్డ్", "రోబో\u200cట్"],
)  # fmt: skip
def test_a_word_of_the_honest_opening_or_the_emergency_number_is_dropped(app, caplog, word):
    words = [{"word": word, "say": {"en-IN": "Marked"}}, {"word": "Airtel Humane", "say": {}}]
    assert _session_info({**app.session_reply, "words": words}).words == (Word("Airtel Humane", {}),)
    assert "code=words_unreadable" in caplog.text and word not in caplog.text


def test_a_huge_list_of_words_costs_no_time(app):
    entry = {"word": "Marked", "say": {"hi-IN": "क" * 60}}
    start = time.perf_counter()
    assert len(_session_info({**app.session_reply, "words": [entry] * 200_000}).words) == 30
    assert time.perf_counter() - start < 0.5


@fast
async def test_session_retries_for_5_seconds(app):
    client = await granted(app)
    app.next["session"] = [NO_REPLY]
    await client.session()
    app.always["session"] = NO_REPLY
    start = now()
    with pytest.raises(NoReply):
        await client.session()
    assert now() - start <= 5


@pytest.mark.parametrize(
    "path",
    [("notice", "ai_text"), ("agent", "language"), ("limits", "silence_seconds"), ("recording", "enabled")],
)
@pytest.mark.parametrize("wrong", ["missing", None, ["x"]])
def test_a_session_with_a_wrong_field_is_no_session(app, path, wrong):
    @fast
    async def run():
        client = await granted(app)
        if wrong == "missing":
            del app.session_reply[path[0]][path[1]]
        else:
            app.session_reply[path[0]][path[1]] = wrong
        with pytest.raises(NoReply) as caught:
            await client.session()
        assert caught.value.code == "bad_reply"

    run()


# ---- knowledge ----


@fast
async def test_knowledge(app):
    client = await granted(app)
    assert await client.knowledge("When are you open?") == ["Open from 9 to 5."]
    assert await client.knowledge(" \0 ") == []
    await client.knowledge("అ" * 900)
    assert len(app.bodies("knowledge")[-1]["query"]) == 500
    assert app.problems == []


@pytest.mark.parametrize(
    "plan",
    [
        NO_REPLY,
        NO_CONNECTION,
        refuse(429, "rate_limited"),
        refuse(500, "internal"),
        Say(200, {"chunks": ["half"], "partial": True}),
        Say(200, {}),
    ],
)
def test_knowledge_without_a_complete_answer_is_nothing_within_2_5_seconds(app, plan):
    @fast
    async def run():
        client = await granted(app)
        app.next["knowledge"] = [plan]
        start = now()
        assert await client.knowledge("Prices?") == []
        assert now() - start <= 2.5
        assert len(app.requests) <= 1

    run()


# ---- the token ----


@pytest.mark.parametrize("code", ["token_invalid", "token_revoked", "token_expired"])
def test_a_dead_token_is_told_once_and_nothing_more_is_sent(app, code):
    @fast
    async def run():
        client = await granted(app)
        told = []
        client.on_dead = told.append
        app.next["metrics"] = [refuse(401, code)]
        for route in ("metrics", "turns", "finish"):
            with pytest.raises(Refused) as caught:
                await client.post(route, encode(VALID[route]))
            assert caught.value.code == code
        assert await client.knowledge("Prices?") == []
        assert told == [code] and client.dead == code
        assert len(app.requests) == 1

    run()


@fast
async def test_another_401_does_not_kill_the_token(app):
    client = await granted(app)
    app.next["metrics"] = [refuse(401, "replayed")]
    with pytest.raises(Refused):
        await client.post("metrics", encode(TOTALS))
    assert client.dead is None


# ---- waits, errors, the wire ----


@fast
async def test_post_until_waits_1_2_4_8_then_15(app):
    client = await granted(app)
    app.always["finish"] = refuse(503, "unavailable")
    start = now()
    with pytest.raises(NoReply):
        await client.post_until(asyncio.get_running_loop().time() + 70, "finish", VALID["finish"])
    assert [round(t - start) for t in app.times("finish")] == [0, 1, 3, 7, 15, 30, 45, 60]


@fast
async def test_errors_hold_no_token_body_or_address(app):
    client = await granted(app)
    app.next["turns"] = [NO_CONNECTION, Say(418, {"error": "Marked Text"}), Say(302, {"error": 5})]
    texts = []
    for _ in range(3):
        with pytest.raises((NoReply, Refused)) as caught:
            await client.post("turns", encode(VALID["turns"]))
        texts.append("".join(traceback.format_exception(caught.value)).splitlines()[-1].split(": ")[-1])
        assert "marked" not in "".join(traceback.format_exception(caught.value))
    assert texts == ["no_reply", "http_418", "http_302"]


def test_text_is_sent_as_real_letters():
    assert encode({"a": "నమస్కారం"}) == '{"a":"నమస్కారం"}'.encode()


async def test_over_a_real_connection(app):
    """The signed bytes are the sent bytes, with Hindi and Telugu inside."""
    async with app.serve() as address:
        client = AppClient(address, SECRET)
        app.next["inbound"] = [refuse(503, "busy")]
        await client.inbound(SIP, INSTANCE)
        assert (await client.session()).language == "en-IN"
        await client.knowledge("दाम क्या है? ధర ఎంత?")
        with pytest.raises(Refused):
            await client.post("turns", b'{"turns":[],"events":[]}')
        await client.aclose()
        closed = AppClient(address, SECRET)
    assert app.bodies("knowledge")[0]["query"] == "दाम क्या है? ధర ఎంత?"
    assert app.problems == ["turns: invalid"]
    with pytest.raises(NoReply):
        await closed.claim(CLAIM)
    await closed.aclose()
