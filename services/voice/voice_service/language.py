"""The language rule (design 3.14): the reply decides the voice."""

from collections.abc import AsyncIterable, AsyncIterator, Sequence

from .engine.base import Language

FIRST_LETTERS = 25
_DANDA = "\u0964\u0965"  # । and ॥ end a sentence in several scripts, so they name no language


def language_of(text: str, current: Language, allowed: Sequence[Language]) -> Language:
    """The language of a reply, from the script of its first letters.

    Any Telugu letter means Telugu, any Devanagari letter Hindi, otherwise English. Hinglish therefore stays
    Hindi. A language that this agent may not speak, and a text without letters, keep the current one.
    """
    start = text[:FIRST_LETTERS]
    found: Language | None = None
    if any("\u0c00" <= ch <= "\u0c7f" for ch in start):
        found = "te-IN"
    elif any("\u0900" <= ch <= "\u097f" and ch not in _DANDA for ch in start):
        found = "hi-IN"
    elif any(ch.isascii() and ch.isalpha() for ch in start):
        found = "en-IN"
    return found if found is not None and found in allowed else current


async def look_ahead(
    text: AsyncIterable[str], letters: int = FIRST_LETTERS
) -> tuple[str, AsyncIterator[str]]:
    """The first letters of a text stream, and the whole stream again."""
    stream, start = aiter(text), ""
    async for chunk in stream:
        start += chunk
        if len(start) >= letters:
            break

    async def whole() -> AsyncIterator[str]:
        if start:
            yield start
        async for chunk in stream:
            yield chunk

    return start, whole()
