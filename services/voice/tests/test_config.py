import pytest

from voice_service.config import ConfigError, load_config
from voice_service.version import VERSION

GOOD = {
    "VOICE_INTERNAL_SECRET": "marked-secret-" + "0" * 32,
    "SARVAM_API_KEY": "marked-key",
    "VOICE_APP_URL": "https://app.test/",
    "VOICE_LIVEKIT_AGENT_NAME": "voice-agent",
}


def test_good_settings():
    config = load_config({**GOOD, "VOICE_INTERNAL_SECRET": f"  {GOOD['VOICE_INTERNAL_SECRET']}\n"})
    assert config.app_url == "https://app.test"
    assert config.secret == GOOD["VOICE_INTERNAL_SECRET"]
    assert (config.engine, config.log_sip_headers) == ("sarvam_livekit", False)
    assert "marked" not in repr(config)


@pytest.mark.parametrize("name", GOOD)
@pytest.mark.parametrize("value", [None, "", "  "])
def test_a_missing_setting_stops_the_process(name, value):
    env = {key: text for key, text in GOOD.items() if key != name} | ({} if value is None else {name: value})
    with pytest.raises(ConfigError, match=name):
        load_config(env)


@pytest.mark.parametrize(
    "name, value",
    [
        ("VOICE_INTERNAL_SECRET", "marked-short" + " " * 40),
        ("VOICE_APP_URL", "http://marked.test"),
        ("VOICE_APP_URL", "marked.test"),
        ("VOICE_APP_URL", "https://"),
        ("VOICE_APP_URL", "https://marked:pass@app.test"),
        ("VOICE_APP_URL", "https://app.test/marked"),
        ("VOICE_APP_URL", "https://app.test?marked=1"),
        ("VOICE_APP_URL", "https://app.test:marked"),
        ("VOICE_ENGINE", "marked"),
        ("VOICE_ENGINE", "fake"),
        ("VOICE_ENGINE", "sarvam_ready_made"),
        ("VOICE_LIVEKIT_AGENT_NAME", "marked name"),
        ("VOICE_MACHINE_DETECTION", "marked"),
    ],
)
def test_a_wrong_setting_stops_the_process_without_showing_it(name, value):
    with pytest.raises(ConfigError, match=name) as caught:
        load_config({**GOOD, name: value})
    assert "marked" not in str(caught.value)


@pytest.mark.parametrize("value, on", [("true", True), ("1", False), ("false", False), ("", False)])
def test_header_names_are_logged_only_when_asked(value, on):
    assert load_config({**GOOD, "VOICE_LOG_SIP_HEADERS": value}).log_sip_headers is on


@pytest.mark.parametrize("value, on", [(None, True), (" ", True), ("on", True), ("off", False)])
def test_machine_detection_is_on_unless_it_is_switched_off(value, on):
    config = load_config(GOOD if value is None else {**GOOD, "VOICE_MACHINE_DETECTION": value})
    assert config.machine_detection is on


def test_the_app_accepts_the_version():
    import re

    assert re.fullmatch(r"[A-Za-z0-9._-]{1,40}", VERSION)


@pytest.mark.parametrize(
    "value, domain",
    [
        (None, None),
        (" ", None),
        ("Trunk-1.zt.plivo.com", "trunk-1.zt.plivo.com"),
        *[
            (wrong, None)
            for wrong in ("marked", "sip:marked.test", "marked.test:5060", "a@marked.test", "marked.test;x=1",
                          "marked..test", "-marked.test", "marked.test/", "10.0.0.1", "marked.test\nb.test")
        ],
    ],
)  # fmt: skip
def test_a_wrong_transfer_domain_only_turns_forwarding_off(value, domain, caplog):
    config = load_config(GOOD if value is None else {**GOOD, "VOICE_SIP_TRANSFER_DOMAIN": value})
    assert config.sip_transfer_domain == domain
    assert ("transfer_domain_wrong" in caplog.text) is bool(value and value.strip() and domain is None)
    assert "marked" not in caplog.text
