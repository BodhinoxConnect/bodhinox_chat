"""What the voice gets instead of the written text (ca2-d): the workspace's own words as they should sound,
and long codes digit by digit. The voice reads every other number by itself.

The text comes in pieces, and any split gives the same result as the whole text: a piece is held back only
while the next letters could still change what is said. The stored turn keeps the original text.
"""

import logging
import re
import unicodedata
from collections.abc import AsyncIterable, AsyncIterator, Sequence

from .engine.base import Language, Word
from .quiet_logs import log_event

_CONTEXT = 40  # letters before a number in which a word such as "price" counts
HELD = "\ue000"  # speak() says with it that a word has begun; the engine takes it out again
_JOINERS = "\u200c\u200d"  # Telugu writes them inside a word

_NUMBER = re.compile(r"\+?\d+(?:(?:[.,:/-]|[^\S\n])\d+)*")
_PHONE = re.compile(r"\+\d{10,14}|(?:91)?[6-9]\d{9}|0\d{9,10}|18[06]0\d{6,7}")  # with its groups joined

# NOT CHECKED YET: a native speaker must read the Hindi and Telugu words of the four lists below.
_UNIT = (
    r"[₹$€£%]|/-|(?:rs|inr|rupees?|lakhs?|crores?|thousand|percent|km|kg|sq)\b"
    r"|रुप|रू|रु(?![\u0900-\u097f])|लाख|करोड|हज\u093c?ार|प्रतिशत|రూ|లక్ష|కోట్ల|కోటి|వేల|శాతం"
)
_PRICE = (
    r"(?:price|costs?|fees?|total|rent|amount|salary|budget|discount|emi|pay|paid)\b"
    r"|क\u093c?ीमत|दाम|फ\u093c?ीस|शुल्क|किराय|कुल|रकम|राशि|ధర|ఖర్చు|ఫీజు|మొత్తం|అద్దె|జీతం"
)
_CODE = (  # directly before the number
    r"\b(?:(?:pin|code|otp|number)(?: is)?|order|invoice|reference|phone|mobile|whatsapp"
    r"|call(?: us)?(?: on| at)?)"
    r"|पिन|कोड|ऑर्डर|नंबर|नम्बर|फ\u093c?ोन|मोबाइल|పిన్|కోడ్|ఆర్డర్|నంబర్|నెంబర్|ఫోన్|మొబైల్"
)
_RANGE = ("to", "or", "and", "से", "या", "और", "నుండి", "నుంచి", "లేదా")

_SENTENCE_END = re.compile(r"[\n!?।॥]|(?<!\brs)(?<!रु)(?<!रू)(?<!రూ)\.(?=\D)", re.IGNORECASE)
_MONEY_BEFORE = re.compile(
    rf"(?<![a-z\u0900-\u097f\u0c00-\u0c7f])(?:{_UNIT}|{_PRICE})(?!.*(?:{_CODE})[\s:#]*$)", re.IGNORECASE
)
_MONEY_AFTER = re.compile(rf"\s*(?:(?:{'|'.join(_RANGE)}|[-–])\s*[\d,.]*\s*)?(?:{_UNIT})", re.IGNORECASE)


def _in_word(ch: str) -> bool:
    """Python's own word test does not count Indian vowel signs."""
    return ch != "" and (ch in _JOINERS or unicodedata.category(ch)[0] in "LMN")


def _latin(ch: str) -> bool:
    return ch.isascii() and ch.isalpha()


def _digit_by_digit(number: str) -> str:
    """A phone number in groups, or every group of 5 or more digits. Anything else comes back as it is."""
    sign = "+" if number.startswith("+") else ""
    groups = re.split(r"[^\S\n]|-", number.removeprefix("+"))
    if all(group.isdecimal() for group in groups):
        digits = "".join(str(int(ch)) for group in groups for ch in group)
        sizes = [len(group) for group in groups]
        # shortcut: a range without a currency such as 65450-72350 looks like a mobile number; the prompt
        # asks for amounts with ₹ and commas. Two round numbers are taken for a range.
        a_range = len(groups) > 1 and min(sizes) >= 4 and all(int(group) % 100 == 0 for group in groups)
        if (
            _PHONE.fullmatch(sign + digits)
            and min(sizes) >= 2  # no list of numbers and no date
            and max(sizes) >= 3
            and (digits[0] != "0" or sizes[0] >= 3)
            and not a_range
        ):
            return sign + " ".join("".join(groups))

    def read(match: re.Match[str]) -> str:
        code = match[0].removeprefix("+")
        if len(code) <= 8 and int(code) % 1000 == 0:
            return match[0]  # 50000 is an amount without its mark, not a code
        return match[0][: -len(code)] + " ".join(code)

    return re.sub(r"(?<!\S)\+?\d{5,}(?!\S)", read, number)


class Spoken:
    """One text on its way to the voice. push() gives what can be said already."""

    def __init__(self, words: Sequence[Word], language: Language) -> None:
        self._given, self._language = words, language
        self._words: list[tuple[str, str]] | None = None  # as written and as said, the longest first
        self._before = ""  # the end of what is done, as it was written
        self._rest = ""
        self._sent = 0  # 1: the first digit of a number that is held back was given already
        self._failed = False

    def push(self, text: str, final: bool = False) -> str:
        self._rest += text
        out: list[str] = []
        if not self._failed:
            try:
                self._run(out, final)
            except Exception:
                self._failed = True
                log_event("spoken_failed", level=logging.WARNING)
        if self._failed:
            out.append(self._rest[self._sent :])
            self._rest, self._sent = "", 0
        return "".join(out)

    @property
    def waits_after_a_space(self) -> bool:
        return bool(self._rest) and not self._sent and self._before[-1:].isspace()

    def _run(self, out: list[str], final: bool) -> None:
        if self._words is None:
            words = [(one.word, one.say.get(self._language, one.word)) for one in self._given]
            changes = any(word != say for word, say in words)
            self._words = sorted(words, key=lambda pair: -len(pair[0])) if changes else []
        while self._rest:
            if (found := self._listed(final)) is None:
                return
            if not found[1] and (self._rest[0] == "+" or self._rest[0].isdecimal()):
                if (found := self._number(final)) is None:
                    # It comes first in any case, and shows the voice that the sentence before has ended.
                    out.append(self._rest[self._sent : 1])
                    self._sent = 1
                    return
            said, length = found if found[1] else (self._rest[0], 1)
            out.append(said[self._sent :])
            self._before = (self._before + self._rest[:length])[-_CONTEXT:]
            self._rest, self._sent = self._rest[length:], 0

    def _listed(self, final: bool) -> tuple[str, int] | None:
        """How a listed word is said and its length; length 0: none starts here. None: not known yet."""
        if self._words and not _in_word(self._before[-1:]):
            for word, say in self._words:
                start = self._rest[: len(word)]
                if start.casefold() != word[: len(start)].casefold():
                    continue
                if len(self._rest) <= len(word) and not final:
                    return None
                if len(start) == len(word) and not _in_word(self._rest[len(word) : len(word) + 1]):
                    return say if say != word else start, len(word)
        return "", 0

    def _number(self, final: bool) -> tuple[str, int] | None:
        """How the number that starts here is said, and its length. None: not known yet."""
        found = _NUMBER.match(self._rest)
        if found is None:  # a plus without a number
            return ("+", 1) if final or len(self._rest) > 1 else None
        number, after = found[0], self._rest[found.end() :]
        if not final and (not after or (len(after) == 1 and (after in ".,:/-" or after.isspace()))):
            return None  # it may go on
        as_written, said = (number, len(number)), _digit_by_digit(number)
        before = unicodedata.normalize("NFC", _SENTENCE_END.split(self._before)[-1])
        if said == number or _latin(self._before[-1:]) or _MONEY_BEFORE.search(before):
            return as_written
        if end := _SENTENCE_END.search(after):
            after = after[: end.start()]
        elif not final:
            following = after.split()
            in_range = following and (following[0].casefold() in _RANGE or following[0][0] in "-–")
            if len(following) <= (3 if in_range else 1):
                return None  # a unit may follow
        if _latin(after[:1]) or _MONEY_AFTER.match(unicodedata.normalize("NFC", after)):
            return as_written
        return said, len(number)


def spoken(text: str, words: Sequence[Word], language: Language) -> str:
    return Spoken(words, language).push(text, final=True)


async def speak(text: AsyncIterable[str], words: Sequence[Word], language: Language) -> AsyncIterator[str]:
    """The same for a text that comes in pieces, with HELD where a word at first has to wait."""
    voice = Spoken(words, language)
    async for piece in text:
        out = voice.push(piece)
        if out or voice.waits_after_a_space:
            # LiveKit lets a sentence go when the next one begins. Without the mark a held back word would
            # make the sentence before it later.
            yield out + (HELD if voice.waits_after_a_space else "")
    if out := voice.push("", final=True):
        yield out
