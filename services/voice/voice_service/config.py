"""Settings from the environment. A missing or wrong one stops the process, so a bad deployment fails its
health check."""

import logging
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from .quiet_logs import log_event

ENGINES = ("sarvam_livekit",)
MIN_SECRET = 32
_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_HOST = re.compile(rf"(?=.{{1,253}}$)(?:{_LABEL}\.)+[a-z][a-z0-9-]*[a-z0-9]", re.IGNORECASE)


class ConfigError(Exception):
    """Names the setting and the rule, never the value."""


@dataclass(frozen=True)
class Config:
    app_url: str  # https://host, without a path
    secret: str = field(repr=False)
    sarvam_api_key: str = field(repr=False)
    agent_name: str
    engine: str = "sarvam_livekit"
    log_sip_headers: bool = False
    sip_transfer_domain: str | None = None  # None: no call is ever forwarded
    machine_detection: bool = True  # only on calls the app makes (ca3-c)


def load_config(env: Mapping[str, str] = os.environ) -> Config:
    def value(name: str) -> str:
        text = env.get(name, "").strip()
        if not text:
            raise ConfigError(f"{name} is not set")
        return text

    secret = value("VOICE_INTERNAL_SECRET")
    if len(secret) < MIN_SECRET:
        raise ConfigError(f"VOICE_INTERNAL_SECRET needs at least {MIN_SECRET} characters")
    agent_name = value("VOICE_LIVEKIT_AGENT_NAME")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", agent_name):
        raise ConfigError("VOICE_LIVEKIT_AGENT_NAME may hold 1 to 64 letters, digits, _ and -")
    engine = env.get("VOICE_ENGINE", "").strip() or "sarvam_livekit"
    if engine not in ENGINES:
        raise ConfigError("VOICE_ENGINE is not a known engine")
    machine_detection = env.get("VOICE_MACHINE_DETECTION", "").strip() or "on"
    if machine_detection not in ("on", "off"):
        raise ConfigError("VOICE_MACHINE_DETECTION is on or off")
    return Config(
        app_url=_https_origin(value("VOICE_APP_URL")),
        secret=secret,
        sarvam_api_key=value("SARVAM_API_KEY"),
        agent_name=agent_name,
        engine=engine,
        log_sip_headers=env.get("VOICE_LOG_SIP_HEADERS", "").strip() == "true",
        sip_transfer_domain=_transfer_domain(env.get("VOICE_SIP_TRANSFER_DOMAIN", "").strip()),
        machine_detection=machine_detection == "on",
    )


def _transfer_domain(text: str) -> str | None:
    """A wrong one only turns forwarding off: callers then hear the message, and other calls go on."""
    if _HOST.fullmatch(text):
        return text.lower()
    if text:
        log_event("transfer_domain_wrong", level=logging.ERROR)
    return None


def _https_origin(text: str) -> str:
    try:
        url = urlsplit(text)
        port = url.port
    except ValueError:
        url, port = None, None
    if url is None or url.scheme != "https" or not url.hostname:
        raise ConfigError("VOICE_APP_URL must start with https://")
    if url.username or url.password or url.path not in ("", "/") or url.query or url.fragment:
        raise ConfigError("VOICE_APP_URL must be only https:// and the host name")
    return f"https://{url.hostname}" + (f":{port}" if port else "")
