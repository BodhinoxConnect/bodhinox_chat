"""Every case of the vectors that the app's own tests use."""

import json
import os
from pathlib import Path

import pytest
from fakes import fast
from fakes_app import FakeApp, Say, verify

from voice_service import signing
from voice_service.app_client import Refused

DOCS = Path(
    os.environ.get("VOICE_INTERNAL_DOCS") or Path(__file__).resolve().parents[3] / "docs" / "voice-internal"
)
SIP = {
    "livekit_call_id": "SCL_1",
    "provider_call_id": None,
    "trunk_id": "ST_1",
    "dialled_number": "+918000000001",
    "caller_number": None,
}
VECTORS = json.loads((DOCS / "test-vectors.json").read_text(encoding="utf-8"))


def named(case):
    return case["name"]


@pytest.mark.parametrize("case", VECTORS["signing"], ids=named)
def test_signs_like_the_app(case):
    body = case["body"].encode()
    header = signing.sign(
        secret=VECTORS[case["secret"]],
        t=case["t"],
        nonce=case["nonce"],
        path=case["path"],
        body=body,
        token=case["token"],
    )
    assert header == case["signature"]


@pytest.mark.parametrize("case", VECTORS["verification"], ids=named)
def test_the_fake_app_checks_like_the_app(case):
    """The other tests trust the fake app to refuse a wrong signature."""
    found = verify(
        header=case["header"],
        secrets=(VECTORS["secret"], VECTORS["next_secret"]),
        path=case["path"],
        body=case["body"].encode(),
        token=case["token"],
        now=case["now"],
    )
    assert found == case["expect"]


def test_key_ids():
    assert {name: signing.key_id(VECTORS[name]) for name in VECTORS["key_ids"]} == VECTORS["key_ids"]


def test_a_nonce_is_22_characters_and_new_each_time():
    nonces = {signing.new_nonce() for _ in range(1000)}
    assert len(nonces) == 1000
    assert all(
        len(n) == 22 and set(n) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        for n in nonces
    )


@pytest.mark.parametrize("case", VECTORS["inbound_fallback"], ids=named)
@fast
async def test_reads_a_refusal_as_the_app_means_it(case):
    app = FakeApp()
    app.always["inbound"] = Say(case["status"], case["reply"])
    with pytest.raises(Refused) as caught:
        await app.client().inbound(SIP, signing.new_nonce())
    assert caught.value.code == case["reply"]["error"] and len(app.requests) == 1
    found, sent = caught.value.fallback, case["reply"].get("fallback")
    assert case["service"] == ("nothing" if found is None else "forward" if found.transfer_to else "message")
    if found:
        assert vars(found) == {key: sent[key] for key in vars(found)}
        assert sent["text"] not in repr(found) and "transfer_to" not in repr(found)
