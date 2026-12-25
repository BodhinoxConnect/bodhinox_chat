"""The opener (design 3.6): that it is an AI, for which business, and the recording notice. Then the greeting.

Code builds and speaks it. The model never writes it and cannot skip it.
"""

from collections.abc import Callable

from .engine.base import Engine, FixedLine, Language

NOTICE_AI = "notice_ai"
NOTICE_RECORDING = "notice_recording"
GREETING = "greeting"
_NOTICE = (NOTICE_AI, NOTICE_RECORDING)


def build_opener(
    ai_text: str, recording_text: str | None, greeting: str | None, language: Language
) -> tuple[FixedLine, ...]:
    """The texts as the app sent them; nothing is added. `recording_text` is None when recording is off."""
    if not ai_text.strip():
        raise ValueError("the AI notice is empty")
    lines = [FixedLine(NOTICE_AI, ai_text.strip(), language)]
    if recording_text is not None:
        if not recording_text.strip():
            raise ValueError("the recording notice is empty")
        lines.append(FixedLine(NOTICE_RECORDING, recording_text.strip(), language))
    if greeting and greeting.strip():
        lines.append(FixedLine(GREETING, greeting.strip(), language))
    return tuple(lines)


async def play_opener(
    engine: Engine,
    opener: tuple[FixedLine, ...],
    *,
    notice_done: Callable[[], None],
    after_notice: FixedLine | None = None,
) -> bool:
    """Speaks the notice word for word, first, and without a way to interrupt it. Then the rest.

    `notice_done` is called at the moment the notice has finished: only from then on are the caller's words
    kept.
    `after_notice` is the sentence of a takeover. True when the notice was played to its end.
    """
    if not opener or opener[0].key != NOTICE_AI:
        raise ValueError("an opener starts with the AI notice")
    for line in opener:
        if line.key in _NOTICE and not await engine.say(line, interruptible=False):
            return False
    notice_done()
    if after_notice and not await engine.say(after_notice, interruptible=False):
        return True
    for line in opener:
        if line.key not in _NOTICE:
            await engine.say(line, interruptible=True)
    return True
