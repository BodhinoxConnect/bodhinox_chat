"""The LiveKit job (design section 6 and 3.16): the settings that are really set, and the room adapter."""

import asyncio
import json
from dataclasses import fields
from types import SimpleNamespace
from typing import Any, get_args

import aiohttp
import pytest
from fakes_app import SECRET

pytest.importorskip("livekit.agents")

from livekit import api, rtc  # noqa: E402

from voice_service import main as service  # noqa: E402
from voice_service.config import load_config  # noqa: E402
from voice_service.engine.base import RoomNotFound  # noqa: E402

ENV = {
    "VOICE_APP_URL": "https://app.example.test",
    "VOICE_INTERNAL_SECRET": SECRET,
    "SARVAM_API_KEY": "no-key",
    "VOICE_LIVEKIT_AGENT_NAME": "voice-test",
}
MARKED = "+919876543210"


# ---- the worker ----


def test_the_shutdown_window_is_really_set():
    server = service.build_server("voice-test")
    assert server._session_end_timeout == 420, "saving: 400 s of our own, inside LiveKit's limit"
    assert server._shutdown_process_timeout == 30
    assert server._drain_timeout >= 3600, "longer than any call plus saving"
    assert server._agent_name == "voice-test", "only the dispatch rule that names it starts this agent"
    assert server._entrypoint_fnc is service.entry and server._session_end_fnc is service.after_call
    assert server._request_fnc is None


@pytest.mark.parametrize(
    "change, word",
    [
        ({"VOICE_ENGINE": "sarvam_ready_made"}, "VOICE_ENGINE"),
        ({"VOICE_ENGINE": "fake"}, "VOICE_ENGINE"),
        ({"VOICE_LIVEKIT_AGENT_NAME": ""}, "VOICE_LIVEKIT_AGENT_NAME"),
        ({"VOICE_INTERNAL_SECRET": "short-secret-value"}, "VOICE_INTERNAL_SECRET"),
        ({"SARVAM_API_KEY": ""}, "SARVAM_API_KEY"),
        ({"VOICE_APP_URL": "http://app.example.test"}, "VOICE_APP_URL"),
    ],
)
def test_a_wrong_setting_stops_the_process_before_the_worker_starts(monkeypatch, change, word):
    monkeypatch.setattr(service.cli, "run_app", lambda server: pytest.fail("the worker started"))
    with pytest.raises(SystemExit) as stopped:
        service.main(["start"], {**ENV, **change})
    text = str(stopped.value)
    assert word in text and stopped.value.code != 0
    assert "short-secret-value" not in text and SECRET not in text, (
        "the text names the setting, never a value"
    )


def test_good_settings_start_the_worker_with_the_agent_name(monkeypatch):
    started = []
    monkeypatch.setattr(service.cli, "run_app", started.append)
    monkeypatch.setattr(service.sys, "argv", ["main"])
    service.main(["start"], ENV)
    assert started[0]._agent_name == "voice-test" and service.sys.argv == ["main", "start"]


def test_the_engine_named_in_the_settings_is_built():
    engine = service.make_engine(load_config(ENV))
    assert engine.name == "sarvam_livekit"


def test_nothing_here_can_start_a_call():
    import inspect

    from voice_service import call
    from voice_service.engine import sarvam_livekit

    for module in (service, call, sarvam_livekit):
        source = inspect.getsource(module)
        for word in ("create_sip_participant", "CreateSIPParticipant", "create_dispatch"):
            assert word not in source, f"{module.__name__} holds {word}"
        # The forward of a refused call (ca3-b) is the one way to another phone.
        places = 1 if module is service else 0
        for word in ("transfer_sip", "TransferSIPParticipant"):
            assert source.count(word) == places, f"{module.__name__}: {word}"
        # Asked for in one place of call.py, the fallback; main.py only defines it.
        asked = 0 if module is sarvam_livekit else 1
        assert source.count("transfer_caller") == asked, f"{module.__name__} transfers"
    assert "self._room.transfer_caller(" in inspect.getsource(call.Call._transfer)
    assert inspect.getsource(call).count("self._transfer(") == 1
    assert "self._transfer(" in inspect.getsource(call.Call._fallback_steps)


# ---- the job ----


class FakeParticipant:
    def __init__(self, identity: str, kind: Any, attributes: dict[str, str] | None = None) -> None:
        self.identity, self.kind, self.attributes = identity, kind, attributes or {}
        self.disconnect_reason: Any = None
        self.track_publications = {"t1": FakePublication()}


class FakePublication:
    def __init__(self) -> None:
        self.subscribed = False

    def set_subscribed(self, value: bool) -> None:
        self.subscribed = value


class FakeRtcRoom:
    name = f"call-_{MARKED}_x"

    def __init__(self) -> None:
        self.handlers: dict[str, Any] = {}
        self.remote_participants: dict[str, Any] = {}
        self.connected = True
        self.connection_state = rtc.ConnectionState.CONN_CONNECTED
        self.rpc: list[dict[str, Any]] = []
        self.local_participant = SimpleNamespace(perform_rpc=self._rpc)
        self.headers: Any = {"headers": {"X-Plivo-CallUUID": "secret-value", "From": MARKED}}

    def on(self, name: str, handler: Any) -> None:
        self.handlers[name] = handler

    def isconnected(self) -> bool:
        return self.connected

    async def _rpc(self, **arguments: Any) -> str:
        self.rpc.append(arguments)
        return json.dumps(self.headers)


class FakeRoomApi:
    def __init__(self) -> None:
        self.calls: list[Any] = []
        self.errors: list[Exception] = []

    async def delete_room(self, request: Any) -> None:
        self.calls.append(("delete_room", request.room))
        if self.errors:
            raise self.errors.pop(0)

    async def remove_participant(self, request: Any) -> None:
        self.calls.append(("remove_participant", request.room, request.identity))
        if self.errors:
            raise self.errors.pop(0)


class FakeJob:
    def __init__(self, metadata: str = "") -> None:
        self.room = FakeRtcRoom()
        self.room_api = FakeRoomApi()
        self.api = SimpleNamespace(room=self.room_api)
        self.job = SimpleNamespace(
            metadata=metadata, room=SimpleNamespace(creation_time_ms=0, creation_time=0)
        )
        self.proc = SimpleNamespace(userdata={})
        self.journal: list[Any] = []
        self.caller = FakeParticipant(
            f"sip_{MARKED}", rtc.ParticipantKind.PARTICIPANT_KIND_SIP, {"sip.callID": "S1"}
        )

    async def connect(self, **options: Any) -> None:
        self.journal.append(("connect", options))

    async def wait_for_participant(self, *, kind: Any) -> Any:
        self.journal.append(("wait", kind))
        return self.caller

    def shutdown(self) -> None:
        self.journal.append("shutdown")


def not_found() -> Exception:
    return api.TwirpError(api.TwirpErrorCode.NOT_FOUND, "gone", status=404)


async def test_the_room_adapter_finds_the_caller_and_subscribes_only_when_told():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    assert room.rtc_room is job.room and room.is_connected() and not room.other_agent_present()
    caller = await room.wait_for_caller("sip")
    assert (caller.identity, caller.kind, caller.attributes) == (f"sip_{MARKED}", "sip", {"sip.callID": "S1"})
    assert job.journal == [("wait", rtc.ParticipantKind.PARTICIPANT_KIND_SIP)]
    publication = job.caller.track_publications["t1"]
    late = FakePublication()
    job.room.handlers["track_published"](late, job.caller)
    assert not publication.subscribed and not late.subscribed, "nothing is subscribed while it rings"
    room.subscribe_caller()
    assert publication.subscribed
    job.room.handlers["track_published"](late, job.caller)  # after a reconnect the caller has a new track
    other = FakePublication()
    job.room.handlers["track_published"](other, FakeParticipant("someone-else", 0))
    assert late.subscribed and not other.subscribed


async def test_a_browser_caller_is_waited_for_as_a_standard_participant():
    job = FakeJob()
    await service.LiveKitCallRoom(job).wait_for_caller("browser")
    assert job.journal == [("wait", rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD)]


async def test_only_the_callers_own_keys_are_handed_on():
    job, keys = FakeJob(), []
    room = service.LiveKitCallRoom(job)
    press = job.room.handlers["sip_dtmf_received"]
    room.on_key = keys.append
    press(rtc.SipDTMF(code=9, digit="9", participant=job.caller))
    assert keys == [], "no caller is known yet"
    await room.wait_for_caller("sip")
    press(rtc.SipDTMF(code=9, digit="9", participant=FakeParticipant("someone-else", 0)))
    press(rtc.SipDTMF(code=9, digit="9"))  # sent by a server
    assert keys == []
    press(rtc.SipDTMF(code=9, digit="9", participant=job.caller))
    press(rtc.SipDTMF(code=11, digit="#", participant=job.caller))
    assert keys == ["9", "#"]


def test_the_event_for_keys_has_this_name_in_the_installed_package():
    assert "sip_dtmf_received" in get_args(rtc.room.EventTypes)
    assert [field.name for field in fields(rtc.SipDTMF)] == ["code", "digit", "participant"]


async def test_another_agent_in_the_room_is_seen():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    job.room.remote_participants["a"] = FakeParticipant("agent-2", rtc.ParticipantKind.PARTICIPANT_KIND_AGENT)
    assert room.other_agent_present()
    job.room.connected = False
    assert not room.is_connected()


@pytest.mark.parametrize(
    "ms, seconds, expected",
    [(1_800_000_000_500, 1_800_000_000, 1_800_000_000.5), (0, 1_800_000_000, 1_800_000_000.0), (0, 0, None)],
)
def test_the_age_of_the_room_comes_from_the_job(ms, seconds, expected):
    job = FakeJob()
    job.job.room = SimpleNamespace(creation_time_ms=ms, creation_time=seconds)
    assert service.LiveKitCallRoom(job).created_at() == expected


async def test_the_caller_leaving_or_the_room_closing_is_noticed():
    reasons = rtc.DisconnectReason
    for reason, expected in (
        ("caller left", "left"),
        (reasons.ROOM_DELETED, "left"),
        (reasons.ROOM_CLOSED, "left"),
        (reasons.SIGNAL_CLOSE, "lost"),
        (reasons.CONNECTION_TIMEOUT, "lost"),
        (reasons.DUPLICATE_IDENTITY, "lost"),
        (reasons.PARTICIPANT_REMOVED, "lost"),
        (reasons.UNKNOWN_REASON, "lost"),
    ):
        job = FakeJob()
        room = service.LiveKitCallRoom(job)
        await room.wait_for_caller("sip")
        gone = asyncio.create_task(room.caller_gone())
        job.room.handlers["participant_disconnected"](FakeParticipant("someone-else", 0))
        await asyncio.sleep(0)
        assert not gone.done()
        if reason == "caller left":
            job.caller.disconnect_reason = reasons.CLIENT_INITIATED
            job.room.handlers["participant_disconnected"](job.caller)
        else:
            job.room.handlers["disconnected"](reason)
        assert await asyncio.wait_for(gone, 1) == expected, reason


@pytest.mark.parametrize("after", ["comes back", "has left", "connection fails"])
async def test_a_new_connection_of_our_own_is_not_a_caller_who_left(monkeypatch, after):
    # LiveKit reports everybody as gone, without a reason, while it makes our connection anew.
    monkeypatch.setattr(service, "CHECK_SECONDS", 0.01)
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    await room.wait_for_caller("sip")
    gone = asyncio.create_task(room.caller_gone())
    job.room.connection_state = rtc.ConnectionState.CONN_RECONNECTING
    job.room.handlers["participant_disconnected"](job.caller)
    await asyncio.sleep(0.1)
    assert not gone.done()
    if after == "connection fails":
        job.room.connected = False
        job.room.handlers["disconnected"](rtc.DisconnectReason.SIGNAL_CLOSE)
        assert await asyncio.wait_for(gone, 1) == "lost"
        return
    if after == "comes back":
        job.room.remote_participants[job.caller.identity] = job.caller
    job.room.connection_state = rtc.ConnectionState.CONN_CONNECTED
    if after == "has left":
        assert await asyncio.wait_for(gone, 1) == "left"
        return
    await asyncio.sleep(0.1)
    assert not gone.done()
    job.caller.disconnect_reason = rtc.DisconnectReason.CLIENT_INITIATED
    job.room.handlers["participant_disconnected"](job.caller)
    assert await asyncio.wait_for(gone, 1) == "left"


async def test_deleting_the_room_calls_the_room_api_directly_and_shows_its_errors():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    await room.delete()
    assert job.room_api.calls == [("delete_room", job.room.name)]
    job.room_api.errors = [not_found()]
    with pytest.raises(RoomNotFound):
        await room.delete()
    job.room_api.errors = [api.TwirpError(api.TwirpErrorCode.UNAVAILABLE, "down", status=503)]
    with pytest.raises(api.TwirpError):
        await room.delete()
    job.room_api.errors = [ConnectionError("down")]
    with pytest.raises(ConnectionError):
        await room.delete()
    assert job.journal == [], "ending the job is a separate step"


async def test_removing_the_caller():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    await room.remove_caller()
    assert job.room_api.calls == [], "nobody to remove yet"
    await room.wait_for_caller("sip")
    await room.remove_caller()
    assert job.room_api.calls == [("remove_participant", job.room.name, f"sip_{MARKED}")]
    job.room_api.errors = [not_found()]
    await room.remove_caller()  # already gone counts as done
    job.room_api.errors = [api.TwirpError(api.TwirpErrorCode.UNAVAILABLE, "down", status=503)]
    with pytest.raises(api.TwirpError):
        await room.remove_caller()


async def test_only_the_names_of_the_sip_headers_leave_the_adapter():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    assert await room.sip_header_names() == [] and job.room.rpc == []
    await room.wait_for_caller("sip")
    assert await room.sip_header_names() == ["X-Plivo-CallUUID", "From"]
    assert job.room.rpc == [
        {"destination_identity": f"sip_{MARKED}", "method": "lk.sip.GetRemoteHeaders", "payload": "{}"}
    ]
    job.room.headers = {"headers": ["not", "a", "map"]}
    assert await room.sip_header_names() == []


async def test_shutdown_ends_the_job():
    job = FakeJob()
    service.LiveKitCallRoom(job).shutdown()
    assert job.journal == ["shutdown"]


class FakeCall:
    made: list["FakeCall"] = []

    def __init__(self, room: Any, app: Any, engine: Any, **options: Any) -> None:
        self.room, self.app, self.engine, self.options = room, app, engine, options
        self.journal: list[str] = []
        FakeCall.made.append(self)

    async def run(self) -> None:
        self.journal.append("run")

    async def save(self) -> None:
        self.journal.append("save")


async def test_the_job_connects_without_subscribing_runs_the_call_and_saves_afterwards(monkeypatch, caplog):
    for name, value in {**ENV, "VOICE_LOG_SIP_HEADERS": "true", "VOICE_MACHINE_DETECTION": "off"}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(service, "Call", FakeCall)
    FakeCall.made = []
    job = FakeJob(metadata='{"v":1,"claim":"bvc_marked-claim"}')
    await service.entry(job)
    [call] = FakeCall.made
    assert job.journal == [("connect", {"auto_subscribe": service.AutoSubscribe.SUBSCRIBE_NONE})]
    assert isinstance(call.room, service.LiveKitCallRoom) and call.engine.name == "sarvam_livekit"
    assert call.options == {
        "metadata": '{"v":1,"claim":"bvc_marked-claim"}',
        "log_sip_headers": True,
        "detect_machines": False,
    }
    assert call.journal == ["run"], "the main function saves nothing"
    await service.after_call(job)
    assert call.journal == ["run", "save"] and job.proc.userdata == {}
    await service.after_call(job)  # a job that never made a call has nothing to save
    assert call.journal == ["run", "save"]
    assert "marked-claim" not in caplog.text and MARKED not in caplog.text
    await call.app.aclose()


async def test_a_phone_call_has_no_metadata(monkeypatch):
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(service, "Call", FakeCall)
    FakeCall.made = []
    await service.entry(FakeJob())
    assert FakeCall.made[0].options == {"metadata": None, "log_sip_headers": False, "detect_machines": True}
    await FakeCall.made[0].app.aclose()


# ---- a phone that the app dials (ca3-c) ----


def phone(status: str = "ringing", identity: str = "callee", kind: Any = None) -> FakeParticipant:
    sip = rtc.ParticipantKind.PARTICIPANT_KIND_SIP
    return FakeParticipant(identity, sip if kind is None else kind, {"sip.callStatus": status})


async def test_only_the_dialled_phone_is_waited_for_and_only_active_is_an_answer():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    joins, changes = (
        job.room.handlers[f"participant_{name}"] for name in ("connected", "attributes_changed")
    )
    waiting = asyncio.create_task(room.wait_for_phone())
    answered = asyncio.create_task(room.phone_answered())
    await asyncio.sleep(0)
    joins(phone("active", identity="somebody"))
    joins(phone("active", kind=rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD))
    await asyncio.sleep(0)
    assert not waiting.done()
    callee = phone("dialing")
    joins(callee)
    assert (await asyncio.wait_for(waiting, 1)).identity == "callee"
    for status in ("ringing", "automation", "hangup", "ACTIVE", ""):
        callee.attributes["sip.callStatus"] = status
        changes({"sip.callStatus": status}, callee)
        await asyncio.sleep(0.01)
        assert not answered.done(), status
    assert room.phone_states() == {"dialing", "ringing", "automation", "hangup", "ACTIVE", ""}
    assert not callee.track_publications["t1"].subscribed
    # Our own connection was made anew: LiveKit has a new object for the same phone.
    again = phone("active")
    joins(again)
    await asyncio.wait_for(answered, 1)
    assert "active" in room.phone_states()
    room.subscribe_caller()
    assert again.track_publications["t1"].subscribed


async def test_a_phone_that_is_there_already_and_answered_is_found():
    job = FakeJob()
    job.room.remote_participants["callee"] = phone("active")
    room = service.LiveKitCallRoom(job)
    await asyncio.wait_for(room.wait_for_phone(), 1)
    await asyncio.wait_for(room.phone_answered(), 1)


@pytest.mark.parametrize(
    "reason, name",
    [
        (rtc.DisconnectReason.USER_REJECTED, "USER_REJECTED"),
        (rtc.DisconnectReason.USER_UNAVAILABLE, "USER_UNAVAILABLE"),
        (rtc.DisconnectReason.SIP_TRUNK_FAILURE, "SIP_TRUNK_FAILURE"),
        (rtc.DisconnectReason.ROOM_DELETED, "ROOM_DELETED"),
        (99, None),
    ],
)
async def test_why_the_phone_left_is_kept_also_when_it_leaves_at_once(reason, name):
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    waiting = asyncio.create_task(room.wait_for_phone())
    await asyncio.sleep(0)
    callee = phone()
    job.room.handlers["participant_connected"](callee)  # both before any other task runs
    callee.disconnect_reason = reason
    job.room.handlers["participant_disconnected"](callee)
    job.room.handlers["disconnected"](rtc.DisconnectReason.ROOM_DELETED)
    assert await asyncio.wait_for(room.caller_gone(), 1) == "left"
    assert (await waiting).identity == "callee" and room.why_left() == name


async def test_the_end_of_the_room_is_no_reason_of_the_phone():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    waiting = asyncio.create_task(room.wait_for_phone())
    await asyncio.sleep(0)
    job.room.handlers["disconnected"](rtc.DisconnectReason.ROOM_DELETED)
    assert await asyncio.wait_for(room.caller_gone(), 1) == "left" and room.why_left() is None
    with pytest.raises(RuntimeError):
        await room.remove_caller()  # nobody to remove is not a room that was ended: a phone may still come
    waiting.cancel()


async def test_a_call_that_came_in_never_takes_another_participant_for_its_caller():
    job = FakeJob()
    room = service.LiveKitCallRoom(job)
    await room.wait_for_caller("sip")
    job.room.handlers["participant_connected"](phone("active"))
    room.subscribe_caller()
    assert job.caller.track_publications["t1"].subscribed


# ---- the forward of a refused call (ca3-b) ----


class FakeLiveKitAPI:
    made: list["FakeLiveKitAPI"] = []
    reply: Any = None  # a status, or an error

    def __init__(self, **options: Any) -> None:
        self.options, self.requests, self.closed = options, [], False
        self.sip = SimpleNamespace(transfer_sip_participant=self._transfer)
        FakeLiveKitAPI.made.append(self)

    async def _transfer(self, request: Any) -> Any:
        self.requests.append(request)
        if isinstance(self.reply, Exception):
            raise self.reply
        return api.TransferSIPParticipantResponse(status=self.reply)

    async def aclose(self) -> None:
        self.closed = True


@pytest.fixture
def livekit_api(monkeypatch):
    FakeLiveKitAPI.made = []
    FakeLiveKitAPI.reply = api.SIPTransferStatus.STS_TRANSFER_SUCCESSFUL
    monkeypatch.setattr(service.api, "LiveKitAPI", FakeLiveKitAPI)
    return FakeLiveKitAPI


async def test_the_caller_is_transferred_once_and_without_a_repeat_by_livekit(livekit_api):
    job = FakeJob()
    room = service.LiveKitCallRoom(job, "trunk-1.zt.plivo.com")
    with pytest.raises(RuntimeError):
        await room.transfer_caller("919812345678", 25.0)  # nobody is there yet
    await room.wait_for_caller("sip")
    assert room.can_transfer()
    await room.transfer_caller("919812345678", 21.5)
    [made] = livekit_api.made
    [request] = made.requests
    assert made.options["failover"] is False and made.closed
    assert request.transfer_to == "sip:+919812345678@trunk-1.zt.plivo.com"
    assert (request.room_name, request.participant_identity) == (job.room.name, f"sip_{MARKED}")
    assert request.ringing_timeout.ToMilliseconds() == 21_500 and request.play_dialtone
    with pytest.raises(RuntimeError):
        await room.transfer_caller("919812345678", 21.5)
    assert len(livekit_api.made) == 1


@pytest.mark.parametrize(
    "reply",
    [
        api.SIPTransferStatus.STS_TRANSFER_FAILED,
        api.SIPTransferStatus.STS_TRANSFER_ONGOING,
        api.TwirpError(api.TwirpErrorCode.UNAVAILABLE, "busy", status=503),
    ],
)
async def test_a_transfer_that_was_not_taken_raises(livekit_api, reply):
    livekit_api.reply = reply
    room = service.LiveKitCallRoom(FakeJob(), "trunk-1.zt.plivo.com")
    await room.wait_for_caller("sip")
    with pytest.raises((RuntimeError, api.TwirpError)):
        await room.transfer_caller("919812345678", 25.0)
    assert livekit_api.made[0].closed


async def test_without_the_domain_nothing_is_transferred(livekit_api):
    room = service.LiveKitCallRoom(FakeJob())
    await room.wait_for_caller("sip")
    assert not room.can_transfer()
    with pytest.raises(RuntimeError):
        await room.transfer_caller("919812345678", 25.0)
    assert livekit_api.made == []


async def test_livekits_own_client_sends_a_failed_transfer_only_once(monkeypatch):
    """The real client against a project address of LiveKit Cloud, where it would try other regions."""
    posts: list[str] = []

    def post(self: Any, url: str, **_: Any) -> Any:
        posts.append(url)
        raise aiohttp.ClientConnectionError("down")

    monkeypatch.setattr(aiohttp.ClientSession, "post", post)
    monkeypatch.setenv("LIVEKIT_URL", "wss://test.livekit.cloud")
    monkeypatch.setenv("LIVEKIT_API_KEY", "key")
    monkeypatch.setenv("LIVEKIT_API_SECRET", "secret-" + "0" * 32)
    room = service.LiveKitCallRoom(FakeJob(), "trunk-1.zt.plivo.com")
    await room.wait_for_caller("sip")
    with pytest.raises(aiohttp.ClientConnectionError):
        await room.transfer_caller("919812345678", 25.0)
    assert len(posts) == 1 and posts[0].endswith("/livekit.SIP/TransferSIPParticipant")


async def test_the_job_hands_the_domain_to_the_room(monkeypatch):
    for name, value in {**ENV, "VOICE_SIP_TRANSFER_DOMAIN": "trunk-1.zt.plivo.com"}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(service, "Call", FakeCall)
    FakeCall.made = []
    await service.entry(FakeJob())
    assert FakeCall.made[0].room.can_transfer()
    await FakeCall.made[0].app.aclose()
