"""SIP attributes of the caller to the fields of `inbound` (design 3.3). No value from here is ever logged."""

import re
from collections.abc import Mapping

_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_PROVIDER_ID = re.compile(r"[A-Za-z0-9_.:@-]{1,200}")
_NUMBER = re.compile(r"\+?[0-9]{3,20}")
MAX_CALLER_NUMBER = 64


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
    """True when LiveKit says the caller is on the line: an agent before this one answered."""
    return attributes.get("sip.callStatus") == "active"
