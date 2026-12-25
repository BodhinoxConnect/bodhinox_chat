"""Shared by all tests. The fakes are in fakes.py (time, app, room, engine) and fakes_app.py (the app's
side)."""

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for folder in (ROOT, ROOT / "tests"):
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))

from fakes_app import FakeApp  # noqa: E402


@pytest.fixture
def app() -> FakeApp:
    return FakeApp()


@pytest.fixture(autouse=True)
def no_real_settings(monkeypatch):
    """No test can pick up a real key or reach a real project."""
    for name in (
        "VOICE_INTERNAL_SECRET",
        "SARVAM_API_KEY",
        "VOICE_APP_URL",
        "LIVEKIT_URL",
        "LIVEKIT_API_KEY",
        "LIVEKIT_API_SECRET",
    ):
        monkeypatch.delenv(name, raising=False)
