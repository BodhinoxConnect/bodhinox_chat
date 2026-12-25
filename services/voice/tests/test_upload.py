import asyncio
import hashlib

import pytest
from fakes import T0, fast, now, now_ms
from fakes_app import NO_CONNECTION, NO_REPLY, TOKEN, UPLOAD_URL, Say, refuse

from voice_service.queue import CallQueue
from voice_service.recorder import Recording
from voice_service.upload import CallEnd, http_put, save_call

DATA = b"OggS" + b"\1" * 500
RECORDING = Recording(DATA, hashlib.sha256(DATA).hexdigest(), 90.0)


def ended(**more) -> CallEnd:
    fields = {
        "outcome": "ended",
        "ended_by": "caller",
        "reason": "caller_hung_up",
        "engine": "sarvam_livekit",
        "answered_at_ms": round(T0 * 1000),
        "ended_at_ms": round(T0 * 1000) + 90_000,
        "duration_seconds": 90,
    }
    return CallEnd(**{**fields, **more})


def rig(app, turns=3):
    client = app.client()
    client._token = TOKEN
    queue = CallQueue(client, started_at_ms=now_ms(), clock=now)
    queue.start()
    for n in range(turns):
        queue.add_turn("caller", f"{n}")
    return client, queue


async def save(app, client, queue, end, recording, **more):
    await save_call(client, queue, end, recording, put=app.put, clock=now, **more)


@fast
async def test_the_order_finish_turns_address_upload_finish(app):
    client, queue = rig(app)
    await save(app, client, queue, ended(), RECORDING)
    assert [request.route for request in app.requests] == [
        "finish",
        "turns",
        "metrics",
        "recording-url",
        "finish",
    ]
    assert [body["recording"] for body in app.finishes] == ["pending", "uploaded"]
    assert app.finishes[0] == {
        "outcome": "ended",
        "ended_by": "caller",
        "reason": "caller_hung_up",
        "answered_at_ms": round(T0 * 1000),
        "ended_at_ms": round(T0 * 1000) + 90_000,
        "duration_seconds": 90,
        "last_seq": 2,
        "recording": "pending",
        "engine": "sarvam_livekit",
    }
    assert app.recording_declared == {
        "content_type": "audio/ogg",
        "bytes": len(DATA),
        "sha256": RECORDING.sha256,
    }
    [(url, headers, data)] = app.uploads
    assert (url, data) == (UPLOAD_URL, DATA)
    assert set(headers) == {"Content-Type", "Content-Length", "If-None-Match", "x-amz-checksum-sha256"}
    assert app.spoken() == ["0", "1", "2"] and app.problems == []


@fast
async def test_without_a_recording(app):
    client, queue = rig(app)
    await save(app, client, queue, ended(), None)
    assert [body["recording"] for body in app.finishes] == ["none"] and app.uploads == []


@fast
async def test_a_call_that_was_never_answered(app):
    client, queue = rig(app, turns=0)
    end = ended(
        outcome="not_answered",
        ended_by="service",
        reason="session_refused",
        answered_at_ms=None,
        duration_seconds=None,
    )
    await save(app, client, queue, end, None)
    assert [request.route for request in app.requests] == ["finish"]
    assert (app.finishes[0]["last_seq"], app.finishes[0]["answered_at_ms"]) == (-1, None)
    assert app.problems == []


@fast
async def test_missing_turns_named_by_the_second_finish_are_sent(app):
    client, queue = rig(app)

    async def put(*args):
        del app.turns[1]
        return 200

    await save_call(client, queue, ended(), RECORDING, put=put, clock=now)
    assert app.spoken() == ["0", "1", "2"]


@pytest.mark.parametrize(
    "plans, state, puts",
    [
        ([503, 200], "uploaded", 2),
        ([NO_REPLY, 412], "uploaded", 2),  # the first try had arrived
        ([NO_CONNECTION, NO_CONNECTION, 200], "uploaded", 1),
        ([500, 500, 500, 200], "failed", 3),
        ([403, 200], "uploaded", 2),
    ],
)
def test_upload_tries(app, plans, state, puts):
    @fast
    async def run():
        client, queue = rig(app)
        app.next_upload = plans
        await save(app, client, queue, ended(), RECORDING)
        assert [body["recording"] for body in app.finishes] == ["pending", state]
        assert len(app.uploads) == puts

    run()


@fast
async def test_a_new_address_only_when_the_old_one_has_run_out(app):
    client, queue = rig(app)
    app.next_upload = [500, 200]
    await save(app, client, queue, ended(), RECORDING)
    assert len(app.bodies("recording-url")) == 1
    client, queue = rig(app)
    old = {"upload_url": UPLOAD_URL, "headers": {}, "expires_at_ms": now_ms() + 5500}
    app.next["recording-url"] = [Say(200, old)]
    app.next_upload = [NO_REPLY, 200]
    await save(app, client, queue, ended(), RECORDING)
    assert len(app.bodies("recording-url")) == 3


@pytest.mark.parametrize("code, state", [("recording_off", "none"), ("recording_done", "uploaded")])
def test_the_app_says_no_to_the_recording(app, code, state):
    @fast
    async def run():
        client, queue = rig(app)
        app.next["recording-url"] = [refuse(409, code)]
        await save(app, client, queue, ended(), RECORDING)
        assert app.finishes[-1]["recording"] == state and app.uploads == []

    run()


@fast
async def test_storage_down_ends_as_failed_in_time_and_the_transcript_is_safe(app):
    client, queue = rig(app)
    app.always["recording-url"] = refuse(503, "storage_unavailable")
    start = now()
    await save(app, client, queue, ended(), RECORDING)
    assert app.finishes[-1]["recording"] == "failed" and len(app.turns) == 3
    assert 200 < now() - start < 300


@fast
async def test_turns_that_cannot_be_sent_do_not_cost_the_recording(app):
    client, queue = rig(app)
    app.always["turns"] = refuse(500, "internal")

    async def put(*args):
        app.always.clear()
        return await app.put(*args)

    await save_call(client, queue, ended(), RECORDING, put=put, clock=now)
    assert [body["recording"] for body in app.finishes] == ["pending", "uploaded"]
    assert app.spoken() == ["0", "1", "2"], "and they are sent after it, when the app takes them again"


@fast
async def test_the_app_comes_back_after_90_seconds(app):
    client, queue = rig(app)
    app.always["*"] = NO_CONNECTION
    asyncio.get_running_loop().call_later(90, app.always.clear)
    await save(app, client, queue, ended(), RECORDING)
    assert app.finishes[-1]["recording"] == "uploaded" and len(app.turns) == 3


@pytest.mark.parametrize("plan", [NO_CONNECTION, NO_REPLY, refuse(503, "busy")])
@pytest.mark.parametrize("route", ["*", "turns", "finish", "recording-url"])
def test_saving_always_stops_before_its_limit(app, plan, route):
    @fast
    async def run():
        client, queue = rig(app)
        app.always[route] = plan
        start = now()
        await save(app, client, queue, ended(), RECORDING)
        assert now() - start <= 400
        assert queue._sender.done()

    run()


@pytest.mark.parametrize("route", ["finish", "turns", "recording-url"])
def test_an_erased_call_uploads_nothing(app, route):
    @fast
    async def run():
        client, queue = rig(app)
        app.next[route] = [refuse(401, "token_invalid")]
        await save(app, client, queue, ended(), RECORDING)
        assert app.uploads == [] and app.requests[-1].route == route

    run()


@fast
async def test_the_address_is_in_no_log_line(app, caplog):
    client, queue = rig(app)
    app.next_upload = [NO_CONNECTION] * 3
    await save(app, client, queue, ended(), RECORDING)
    assert "recording_not_uploaded" in caplog.text
    assert "marked" not in caplog.text and "storage.test" not in caplog.text


async def test_put_over_a_real_connection_keeps_the_address_as_signed(app):
    async with app.serve() as address:
        path = "/storage/a%2Bb?X-Sig=a%2Fb%3D&x=%20y"
        status = await http_put(
            address + path,
            {"Content-Type": "audio/ogg", "Content-Length": str(len(DATA)), "If-None-Match": "*"},
            DATA,
            5,
        )
    [(url, headers, data)] = app.uploads
    assert status == 200 and data == DATA
    assert "X-Sig=a%2Fb%3D" in url or "X-Sig=a/b%3D" in url
    assert headers["Content-Length"] == str(len(DATA)) and "Authorization" not in headers
