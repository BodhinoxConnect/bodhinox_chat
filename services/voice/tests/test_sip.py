"""SIP attributes to the fields of `inbound` (design 3.3)."""

import pytest
from fakes_app import SHAPES

from voice_service.sip import SipFieldsMissing, already_active, inbound_fields

GOOD = {
    "sip.callID": "SCL_abc123",
    "sip.callIDFull": "f81d4fae-7dec@10.0.0.1:5060",
    "sip.trunkID": "ST_xyz",
    "sip.trunkPhoneNumber": "+918000000001",
    "sip.phoneNumber": "+919876543210",
    "sip.callStatus": "ringing",
}


def test_the_five_fields():
    assert inbound_fields(GOOD) == {
        "livekit_call_id": "SCL_abc123",
        "provider_call_id": "f81d4fae-7dec@10.0.0.1:5060",
        "trunk_id": "ST_xyz",
        "dialled_number": "+918000000001",
        "caller_number": "+919876543210",
    }


@pytest.mark.parametrize("value", ["", "has space", "a/b", "x" * 201, "id;tag=1"])
def test_a_provider_id_the_app_would_refuse_becomes_null(value):
    assert inbound_fields({**GOOD, "sip.callIDFull": value})["provider_call_id"] is None
    assert (
        inbound_fields({k: v for k, v in GOOD.items() if k != "sip.callIDFull"})["provider_call_id"] is None
    )


@pytest.mark.parametrize("value", [None, "", "9" * 65])
def test_a_hidden_or_too_long_caller_number_is_null_and_never_a_reason_to_refuse(value):
    attributes = {k: v for k, v in GOOD.items() if k != "sip.phoneNumber"}
    if value is not None:
        attributes["sip.phoneNumber"] = value
    assert inbound_fields(attributes)["caller_number"] is None
    assert inbound_fields({**GOOD, "sip.phoneNumber": "anonymous"})["caller_number"] == "anonymous"
    assert len(inbound_fields({**GOOD, "sip.phoneNumber": "9" * 64})["caller_number"]) == 64


@pytest.mark.parametrize(
    "name, value",
    [
        ("sip.callID", ""),
        ("sip.callID", "x" * 129),
        ("sip.callID", "id with space"),
        ("sip.trunkID", ""),
        ("sip.trunkID", "ST.1"),
        ("sip.trunkPhoneNumber", ""),
        ("sip.trunkPhoneNumber", "12"),
        ("sip.trunkPhoneNumber", "+" + "1" * 20),
        ("sip.trunkPhoneNumber", "1" * 21),
        ("sip.trunkPhoneNumber", "080-0000"),
        ("sip.trunkPhoneNumber", "sip:+918000000001"),
    ],
)
def test_a_needed_field_that_is_missing_or_misshapen_stops_the_post(name, value):
    with pytest.raises(SipFieldsMissing):
        inbound_fields({**GOOD, name: value})
    with pytest.raises(SipFieldsMissing):
        inbound_fields({k: v for k, v in GOOD.items() if k != name})


def test_what_passes_here_fits_the_shapes_of_the_contract():
    for attributes in (
        GOOD,
        {**GOOD, "sip.trunkPhoneNumber": "1" * 20},
        {**GOOD, "sip.trunkPhoneNumber": "123"},
    ):
        for name, value in inbound_fields(attributes).items():
            assert SHAPES["inbound"][name](value), name


def test_call_status():
    assert already_active({**GOOD, "sip.callStatus": "active"})
    assert not already_active(GOOD) and not already_active({})
    assert not already_active({"sip.callStatus": "dialing"})
