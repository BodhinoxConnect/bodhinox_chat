"""The reply decides the voice (design 3.14)."""

import pytest

from voice_service.language import language_of, look_ahead

ALL = ("hi-IN", "en-IN", "te-IN")


@pytest.mark.parametrize(
    "text, language",
    [
        ("नमस्ते, मैं आपकी क्या मदद कर सकती हूँ?", "hi-IN"),
        ("आपका appointment कल 5 बजे है", "hi-IN"),  # Hinglish stays Hindi
        ("Okay, आपका booking confirm है", "hi-IN"),  # mixed first letters
        ("నమస్కారం, మీకు ఏమి కావాలి?", "te-IN"),
        ("Sure, మీ పేరు చెప్పండి", "te-IN"),
        ("Which day suits you?", "en-IN"),
        ("We are open from 9 to 5.", "en-IN"),
    ],
)
def test_the_script_of_the_first_letters_names_the_language(text, language):
    assert language_of(text, "en-IN" if language != "en-IN" else "hi-IN", ALL) == language


def test_telugu_wins_over_devanagari_and_devanagari_over_latin():
    assert language_of("मीరు", "en-IN", ALL) == "te-IN"
    assert language_of("ok जी", "en-IN", ALL) == "hi-IN"


@pytest.mark.parametrize("text", ["", "   ", "123", "9 - 5.", "। ॥", "தமிழ்"])
def test_a_text_without_known_letters_keeps_the_current_language(text):
    assert language_of(text, "te-IN", ALL) == "te-IN"


def test_a_language_that_is_not_allowed_keeps_the_current_one():
    assert language_of("నమస్కారం", "hi-IN", ("hi-IN", "en-IN")) == "hi-IN"
    assert language_of("Hello there", "hi-IN", ("hi-IN",)) == "hi-IN"
    assert language_of("नमस्ते", "en-IN", ("en-IN", "te-IN")) == "en-IN"


def test_only_the_first_25_letters_count():
    # The known weak spot: a Hindi reply that starts with a long English name.
    assert language_of("Shri Venkateshwara Hospital में आपका स्वागत है", "hi-IN", ALL) == "en-IN"
    assert language_of("Apollo Clinic में आपका स्वागत है", "en-IN", ALL) == "hi-IN"


async def test_look_ahead_gives_the_start_and_the_whole_stream_again():
    async def stream():
        for part in ("नम", "स्ते, ", "मैं आपकी क्या ", "मदद कर सकती हूँ?", " धन्यवाद"):
            yield part

    start, whole = await look_ahead(stream())
    assert len(start) >= 25 and language_of(start, "en-IN", ALL) == "hi-IN"
    assert "".join([part async for part in whole]) == "नमस्ते, मैं आपकी क्या मदद कर सकती हूँ? धन्यवाद"


async def test_look_ahead_with_a_short_or_empty_stream():
    async def stream(parts):
        for part in parts:
            yield part

    start, whole = await look_ahead(stream(["Yes."]))
    assert start == "Yes." and [part async for part in whole] == ["Yes."]
    start, whole = await look_ahead(stream([]))
    assert start == "" and [part async for part in whole] == []
