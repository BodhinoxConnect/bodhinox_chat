"""SIP attributes of the caller to the fields of `inbound` (design 3.3). No value from here is ever logged.

Also what the end of a phone that we called means (contract, section 8).
"""

import re
from collections.abc import Mapping, Set
from typing import Literal

_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_PROVIDER_ID = re.compile(r"[A-Za-z0-9_.:@-]{1,200}")
_NUMBER = re.compile(r"\+?[0-9]{3,20}")
MAX_CALLER_NUMBER = 64

CALLEE = "callee"  # the identity the app gives to the phone it dials
Unanswered = tuple[Literal["not_answered", "failed"], str, Literal["caller", "service"]]
# LiveKit's reason when the phone left before the answer: outcome, reason and ended_by of `finish`.
_UNANSWERED: dict[str, Unanswered] = {
    "USER_REJECTED": ("not_answered", "busy", "caller"),
    "USER_UNAVAILABLE": ("not_answered", "not_answered", "caller"),
    "SIP_TRUNK_FAILURE": ("failed", "dial_failed", "service"),
}


def unanswered(disconnect_reason: str | None, states: Set[str]) -> Unanswered:
    """Every other reason, an unknown one or none is `service_error`: the phone may have rung, so the app
    must not phone again by itself. So is a trunk that failed after the phone rang, and every reason after
    `active`: somebody picked up. `states`: each `sip.callStatus` the phone has had."""
    rang = disconnect_reason == "SIP_TRUNK_FAILURE" and "ringing" in states
    reason = "" if rang or "active" in states else disconnect_reason or ""
    return _UNANSWERED.get(reason, ("failed", "service_error", "service"))


class SipFieldsMissing(Exception):
    """A needed attribute is missing or has a wrong shape. The service then neither posts nor answers."""


def inbound_fields(attributes: Mapping[str, str]) -> dict[str, str | None]:
    """The five fields of `inbound` that come from the caller. Raises SipFieldsMissing."""
    call_id = attributes.get("sip.callID", "")
    trunk_id = attributes.get("sip.trunkID", "")
    dialled = attributes.get("sip.trunkPhoneNumber", "")
    # The app allows 20 characters for the number, the plus sign included.
    if not (
        _ID.fullmatch(call_id)
        and _ID.fullmatch(trunk_id)
        and _NUMBER.fullmatch(dialled)
        and len(dialled) <= 20
    ):
        raise SipFieldsMissing
    provider_id = attributes.get("sip.callIDFull", "")
    caller = attributes.get("sip.phoneNumber", "")
    return {
        "livekit_call_id": call_id,
        "provider_call_id": provider_id if _PROVIDER_ID.fullmatch(provider_id) else None,
        "trunk_id": trunk_id,
        "dialled_number": dialled,
        # A hidden number is not a reason to refuse: the app stores a strange one as withheld.
        "caller_number": caller if 0 < len(caller) <= MAX_CALLER_NUMBER else None,
    }


def already_active(attributes: Mapping[str, str]) -> bool:
    """True when LiveKit says the person is on the line: an agent before this one answered, or a phone that we
    called was picked up."""
    return attributes.get("sip.callStatus") == "active"
