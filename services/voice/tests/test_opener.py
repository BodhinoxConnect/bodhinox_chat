"""The opener (design 3.6): the notice first, word for word, and not interruptible."""

import pytest
from fakes import FakeEngine, fast

from voice_service.engine.base import FixedLine
from voice_service.opener import build_opener, play_opener

AI, RECORDED, GREETING = (
    "You speak with an AI assistant of Test Shop.",
    "This call is recorded.",
    "How can I help?",
)


def test_the_parts_and_their_order():
    lines = build_opener(AI, RECORDED, GREETING, "en-IN")
    assert [(line.key, line.text, line.language) for line in lines] == [
        ("notice_ai", AI, "en-IN"),
        ("notice_recording", RECORDED, "en-IN"),
        ("greeting", GREETING, "en-IN"),
    ]


def test_the_recording_text_only_when_recording_is_on_and_the_greeting_only_when_set():
    assert [line.key for line in build_opener(AI, None, GREETING, "hi-IN")] == ["notice_ai", "greeting"]
    assert [line.key for line in build_opener(AI, RECORDED, None, "hi-IN")] == [
        "notice_ai",
        "notice_recording",
    ]
    assert [line.key for line in build_opener(AI, None, "  ", "te-IN")] == ["notice_ai"]


def test_the_text_is_spoken_as_it_comes_and_nothing_is_added():
    text = "आप टेस्ट शॉप के एआई सहायक से बात कर रहे हैं।"
    assert build_opener(f" {text}\n", None, None, "hi-IN")[0].text == text


@pytest.mark.parametrize("ai, recorded", [("", RECORDED), ("  \n", None), (AI, ""), (AI, "   ")])
def test_an_empty_notice_is_never_an_opener(ai, recorded):
    with pytest.raises(ValueError):
        build_opener(ai, recorded, GREETING, "en-IN")


@fast
async def test_the_notice_cannot_be_interrupted_and_the_greeting_can():
    engine, moments = FakeEngine(), []
    lines = build_opener(AI, RECORDED, GREETING, "en-IN")
    assert await play_opener(engine, lines, notice_done=lambda: moments.append(len(engine.journal))) is True
    assert engine.journal == [
        ("say", "notice_ai", AI, False),
        ("say", "notice_recording", RECORDED, False),
        ("say", "greeting", GREETING, True),
    ]
    assert moments == [2], "the notice is done after its last sentence and before the greeting"


@fast
async def test_the_sentence_of_a_takeover_comes_after_the_notice_and_before_the_greeting():
    engine, dropped = FakeEngine(), FixedLine("line_dropped", "The line dropped.", "en-IN")
    await play_opener(
        engine, build_opener(AI, None, GREETING, "en-IN"), notice_done=lambda: None, after_notice=dropped
    )
    assert [entry[1] for entry in engine.journal] == ["notice_ai", "line_dropped", "greeting"]


@pytest.mark.parametrize("unheard", ["notice_ai", "notice_recording"])
@fast
async def test_a_notice_that_does_not_finish_stops_everything_after_it(unheard):
    engine, done = FakeEngine(), []
    engine.unheard = {unheard}
    played = await play_opener(
        engine, build_opener(AI, RECORDED, GREETING, "en-IN"), notice_done=lambda: done.append(1)
    )
    assert played is False and done == []
    assert engine.journal[-1][1] == unheard and "greeting" not in [entry[1] for entry in engine.journal]


@fast
async def test_only_an_opener_that_starts_with_the_ai_notice_is_played():
    engine = FakeEngine()
    for lines in ((), (FixedLine("greeting", GREETING, "en-IN"),)):
        with pytest.raises(ValueError):
            await play_opener(engine, lines, notice_done=lambda: None)
    assert engine.journal == []
