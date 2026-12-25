"""Voices, speeds and model names the service allows (design 3.8).

NOT TESTED YET: the names below are Bulbul v4 Flash speakers that exist in the pinned Sarvam plugin, taken as
placeholders so that every language has a named voice. The CA-0 listening test chooses the real ones, and the
second small PR of the design fills this file and the app's lists together. A voice applies only to its own
language; after a language switch the default voice of the new language speaks.
"""

from dataclasses import dataclass
from typing import Literal

from .engine.base import Language

Gender = Literal["female", "male"]

SPEED_MIN, SPEED_MAX = 0.80, 1.15
SPEEDS = {"slower": 0.90, "normal": 1.00, "faster": 1.10}  # proposed for ca1-e's three choices

HEARING_MODEL = "saaras:v4"
VOICE_MODEL = "bulbul:v4-flash"
DEFAULT_CHAT_MODEL = "sarvam-105b-conversations"
CHAT_MODELS = (DEFAULT_CHAT_MODEL,)


@dataclass(frozen=True)
class Voice:
    name: str
    language: Language
    gender: Gender  # Hindi verb forms in phrases.py follow it


# The first voice of a language is its default.
VOICES: tuple[Voice, ...] = (
    Voice("ritu_hi_customer", "hi-IN", "female"),
    Voice("ishita_en_customer", "en-IN", "female"),
    Voice("kavitha_te_conversation", "te-IN", "female"),
)


def default_voice(language: Language) -> Voice:
    return next(voice for voice in VOICES if voice.language == language)


def pick_voice(name: str | None, language: Language) -> tuple[Voice, bool]:
    """The voice for a language, and whether the wanted name was known for it."""
    for voice in VOICES:
        if voice.name == name and voice.language == language:
            return voice, True
    return default_voice(language), name is None


def clamp_speed(speed: float) -> float:
    """A speed outside the range moves to the nearest end. Not a number: normal."""
    if speed != speed:  # NaN
        return 1.0
    return min(max(speed, SPEED_MIN), SPEED_MAX)


def pick_chat_model(name: str) -> tuple[str, bool]:
    """The model to use, and whether the wanted one was on our own list."""
    return (name, True) if name in CHAT_MODELS else (DEFAULT_CHAT_MODEL, False)
