"""The LiveKit job of the voice service: it holds the calls (design 3.1, 3.16 and section 6).

python -m voice_service.main start     run the worker; LiveKit Cloud does this

Nothing here can start a call: the app dials, and this service waits for the phone (ca3-c). A call that no
agent may take can be forwarded (ca3-b).
Settings come from the environment (config.py); a missing or wrong one stops the process, so a bad deployment
fails its health check.
"""

import asyncio
import json
import os
import sys
from collections.abc import Callable, Mapping, Set
from typing import Any

from livekit import api, rtc
from livekit.agents import AgentServer, AutoSubscribe, JobContext, cli

from .app_client import AppClient
from .call import Call
from .config import Config, ConfigError, load_config
from .engine.base import Caller, CallerKind, Engine, Gone, RoomNotFound, SoundSink
from .quiet_logs import quiet_logs
from .sip import CALLEE, already_active

quiet_logs()  # At import, so it also holds in the process LiveKit starts for each call.

SESSION_END_SECONDS = 420  # saving: the 5 minutes after `finish`, and time for the first `finish` (section 6)
SHUTDOWN_SECONDS = 30  # only small clean-up is left after saving
HEADERS_RPC = "lk.sip.GetRemoteHeaders"
_CALL = "call"
CHECK_SECONDS = 1.0  # between two looks for a caller who may only seem to be gone
_CLOSED = (rtc.DisconnectReason.ROOM_DELETED, rtc.DisconnectReason.ROOM_CLOSED)


class _NoSound:
    def caller_sound(self, pcm: bytes, sample_rate: int, track: int = 0) -> None:
        pass

    def agent_sound(self, pcm: bytes, sample_rate: int, started_at: float) -> None:
        pass


class LiveKitCallRoom:
    """The CallRoom of engine/base.py on a LiveKit job. `rtc_room` is for the engine only."""

    def __init__(self, ctx: JobContext, transfer_domain: str | None = None) -> None:
        self._ctx = ctx
        self._transfer_domain = transfer_domain
        self._transferred = False
        self.rtc_room: rtc.Room = ctx.room
        self.sound: SoundSink = _NoSound()
        self.on_key: Callable[[str], None] = lambda _key: None
        self._caller: rtc.RemoteParticipant | None = None
        self._gone = asyncio.Event()
        self._why: Gone = "left"
        self._reason: int | None = None  # why the caller left, as LiveKit says it
        self._dialled = False  # the app dials this caller
        self._states: set[str] = set()
        self._joined = asyncio.Event()
        self._picked_up = asyncio.Event()
        self._check: asyncio.Task[None] | None = None
        self._subscribed = False
        self.rtc_room.on("participant_connected", self._phone)
        self.rtc_room.on("participant_attributes_changed", lambda _changed, who: self._phone(who))
        self.rtc_room.on("participant_disconnected", self._left)
        self.rtc_room.on("disconnected", self._disconnected)
        self.rtc_room.on("track_published", self._published)
        self.rtc_room.on("sip_dtmf_received", self._key)

    def is_connected(self) -> bool:
        return self.rtc_room.isconnected()

    def other_agent_present(self) -> bool:
        return any(
            participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT
            for participant in self.rtc_room.remote_participants.values()
        )

    def created_at(self) -> float | None:
        room = self._ctx.job.room
        if room.creation_time_ms:
            return room.creation_time_ms / 1000
        return float(room.creation_time) if room.creation_time else None

    async def wait_for_caller(self, kind: CallerKind) -> Caller:
        wanted = (
            rtc.ParticipantKind.PARTICIPANT_KIND_SIP
            if kind == "sip"
            else rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD
        )
        self._caller = await self._ctx.wait_for_participant(kind=wanted)
        return Caller(self._caller.identity, kind, dict(self._caller.attributes))

    async def wait_for_phone(self) -> Caller:
        """Not ctx.wait_for_participant(): that one can miss a phone that is refused at once."""
        self._dialled = True
        for participant in list(self.rtc_room.remote_participants.values()):
            self._phone(participant)
        await self._joined.wait()
        return Caller(CALLEE, "sip", dict(self._caller.attributes) if self._caller else {})

    def _phone(self, participant: rtc.RemoteParticipant) -> None:
        """The dialled phone joined, came back after a reconnect, or has other attributes."""
        if (
            self._dialled
            and participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_SIP
            and participant.identity == CALLEE
        ):
            self._caller = participant
            self._states.add(participant.attributes.get("sip.callStatus", ""))
            self._joined.set()
            if already_active(participant.attributes):
                self._picked_up.set()

    async def phone_answered(self) -> None:
        await self._picked_up.wait()

    def phone_states(self) -> Set[str]:
        return self._states

    async def caller_gone(self) -> Gone:
        await self._gone.wait()
        return self._why

    def why_left(self) -> str | None:
        if self._reason is None:
            return None
        try:
            return str(rtc.DisconnectReason.Name(self._reason))  # type: ignore[arg-type]
        except ValueError:
            return None  # newer than the installed package

    def _is_gone(self, why: Gone, reason: int | None = None) -> None:
        if not self._gone.is_set():
            self._why, self._reason = why, reason
            self._gone.set()

    def _disconnected(self, reason: Any = None) -> None:
        """A closed room is the end of the call. Any other reason is a fault on our side."""
        self._is_gone("left" if reason in _CLOSED else "lost")

    def _left(self, participant: rtc.RemoteParticipant) -> None:
        if self._caller is None or participant.identity != self._caller.identity:
            return
        if participant.disconnect_reason is not None:
            self._is_gone("left", participant.disconnect_reason)
        elif self._check is None or self._check.done():
            self._check = asyncio.create_task(self._look_again(participant.identity))

    async def _look_again(self, identity: str) -> None:
        """Without a reason it may be LiveKit making our own connection anew: it then reports everybody as
        gone, and they come back. So the caller has left only when two looks on a good connection say so."""
        missing = 0
        while missing < 2:
            await asyncio.sleep(CHECK_SECONDS)
            if identity in self.rtc_room.remote_participants or not self.rtc_room.isconnected():
                return  # the caller is back, or "disconnected" tells the end
            connected = self.rtc_room.connection_state == rtc.ConnectionState.CONN_CONNECTED
            missing = missing + 1 if connected else 0
        self._is_gone("left")

    def subscribe_caller(self) -> None:
        self._subscribed = True
        if self._caller is not None:
            for publication in self._caller.track_publications.values():
                publication.set_subscribed(True)

    def _published(self, publication: rtc.RemoteTrackPublication, participant: rtc.RemoteParticipant) -> None:
        # After a reconnect the caller has a new track. Nothing is subscribed before the answer.
        if self._subscribed and self._caller is not None and participant.identity == self._caller.identity:
            publication.set_subscribed(True)

    def _key(self, event: rtc.SipDTMF) -> None:
        """A phone key (ca3-d). LiveKit names no participant when a server or somebody unknown sent it."""
        if self._caller and event.participant and event.participant.identity == self._caller.identity:
            self.on_key(event.digit)

    async def delete(self) -> None:
        """One try. ctx.delete_room() would hide a failure, so the room API is called directly (3.16)."""
        try:
            await self._ctx.api.room.delete_room(api.DeleteRoomRequest(room=self.rtc_room.name))
        except api.TwirpError as error:
            if error.code == api.TwirpErrorCode.NOT_FOUND:
                raise RoomNotFound() from None
            raise

    async def remove_caller(self) -> None:
        if self._caller is None:
            if self._dialled:
                raise RuntimeError("a phone can still come")  # so ending the room is tried again
            return
        try:
            await self._ctx.api.room.remove_participant(
                api.RoomParticipantIdentity(room=self.rtc_room.name, identity=self._caller.identity)
            )
        except api.TwirpError as error:
            if error.code != api.TwirpErrorCode.NOT_FOUND:
                raise

    def can_transfer(self) -> bool:
        return self._transfer_domain is not None

    async def transfer_caller(self, number: str, ring_seconds: float) -> None:
        if self._caller is None or not self._transfer_domain or self._transferred:
            raise RuntimeError("no transfer")
        self._transferred = True
        request = api.TransferSIPParticipantRequest(
            room_name=self.rtc_room.name,
            participant_identity=self._caller.identity,
            transfer_to=f"sip:+{number}@{self._transfer_domain}",
            play_dialtone=True,  # the caller hears it ring instead of silence
        )
        request.ringing_timeout.FromMilliseconds(round(ring_seconds * 1000))
        # Not ctx.api: after an error that one sends the request again through another region, and the staff
        # phone could ring twice.
        client = api.LiveKitAPI(
            api_key=os.environ.get("LIVEKIT_API_KEY"),
            api_secret=os.environ.get("LIVEKIT_API_SECRET"),
            failover=False,
        )
        try:
            reply = await client.sip.transfer_sip_participant(request)
        finally:
            await client.aclose()
        # LiveKit can report a transfer that was not taken without raising.
        if reply.status != api.SIPTransferStatus.STS_TRANSFER_SUCCESSFUL:
            raise RuntimeError("not taken")

    async def sip_header_names(self) -> list[str]:
        """The names only. The values never leave this function."""
        if self._caller is None:
            return []
        reply = await self.rtc_room.local_participant.perform_rpc(
            destination_identity=self._caller.identity, method=HEADERS_RPC, payload=json.dumps({})
        )
        headers = json.loads(reply).get("headers")
        return [str(name) for name in headers] if isinstance(headers, dict) else []

    def shutdown(self) -> None:
        self._ctx.shutdown()


def make_engine(config: Config) -> Engine:
    if config.engine == "sarvam_livekit":
        from .engine.sarvam_livekit import SarvamLiveKitEngine

        return SarvamLiveKitEngine(config.sarvam_api_key)
    raise ConfigError("VOICE_ENGINE is not a known engine")


async def entry(ctx: JobContext) -> None:
    """One job is one call. It ends the room, signals the end of the job and returns; it saves nothing."""
    config = load_config()
    # Nothing is subscribed and nothing published, so the phone keeps ringing until the app has granted.
    await ctx.connect(auto_subscribe=AutoSubscribe.SUBSCRIBE_NONE)
    call = Call(
        LiveKitCallRoom(ctx, config.sip_transfer_domain),
        AppClient(config.app_url, config.secret),
        make_engine(config),
        metadata=ctx.job.metadata or None,  # never logged: it may hold the claim of a browser test
        log_sip_headers=config.log_sip_headers,
        detect_machines=config.machine_detection,
    )
    ctx.proc.userdata[_CALL] = call
    await call.run()


async def after_call(ctx: JobContext) -> None:
    """Saving: `finish`, the turns still waiting, the recording. LiveKit limits it to SESSION_END_SECONDS."""
    call: Any = ctx.proc.userdata.pop(_CALL, None)
    if call is not None:
        await call.save()


def build_server(agent_name: str) -> AgentServer:
    server = AgentServer(session_end_timeout=SESSION_END_SECONDS, shutdown_process_timeout=SHUTDOWN_SECONDS)
    # With a name, LiveKit starts this agent only through the dispatch rule that names it.
    server.rtc_session(entry, agent_name=agent_name, on_session_end=after_call)
    return server


def main(argv: list[str] | None = None, env: Mapping[str, str] = os.environ) -> None:
    try:
        config = load_config(env)
        make_engine(config)
    except ConfigError as error:
        # The text names the setting and the rule, never a value.
        raise SystemExit(f"voice service: {error}") from None
    sys.argv = [sys.argv[0], *(sys.argv[1:] if argv is None else argv)]
    cli.run_app(build_server(config.agent_name))


if __name__ == "__main__":
    main()
