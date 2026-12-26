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

# A Hindi or Telugu word starts here: the short forms below are also the end of many longer words.
_START = r"(?<![\u0900-\u097f\u0c00-\u0c7f])"

# NOT CHECKED YET: a native speaker must read the Hindi and Telugu words of all lists here.
_MONEY = (
    r"(?:[₹$€£]|/-|(?<![a-z])(?:rs|inr|rupees?|dollars?|lakhs?|crores?|thousand|mrp|prices?|costs?|fees?|total"
    r"|rent|rates?|amount|salary|budget|discount|charges?|deposit|loan|balance|worth|emi|pay|paid)\b"
    rf"|{_START}(?:रुप|रू|रु(?![\u0900-\u097f])|डॉलर|लाख|करोड|हज\u093c?ार|क\u093c?ीमत|दाम|फ\u093c?ीस|शुल्क"
    r"|किराय|कुल|रकम|राशि|वेतन|सैलरी|రూ|రు(?![\u0c00-\u0c7f])|డాలర్|లక్ష|కోట్ల|కోటి|వేల|ధర|ఖరీదు|రేటు|ఖర్చు|ఫీజు"
    r"|మొత్తం|అద్దె|జీతం))"
)
_COUNT = (
    r"(?:%|(?:percent|kms?|kgs?|kilomet(?:er|re)s?|met(?:er|re)s?|sq|sqft|feet|ft|people|persons?|students?"
    r"|customers?|users?|members?|visitors?|units?|pieces?|items?|seats?|steps?|hours?|days?|years?)\b"
    r"|प्रतिशत|किमी|किलो|मीटर|वर्ग|फ\u093c?ुट|लोग|छात्र|ग्राहक|सदस्य|दिन|శాతం|కిమీ|కిలో|మీటర్|చదరపు|అడుగు|మంది"
    r"|విద్యార్థు|సభ్యు|రోజు)"
)
# These stand directly before their number. After a sure one only a unit right behind the number makes it an
# amount. After another one, such as "order", any word about money in the sentence does.
_SURE = (
    rf"(?:\b(?:pin|code|otp)(?: number)?(?: is)?|{_START}(?:पिन|कोड|ओटीपी)(?: है)?"
    rf"|{_START}(?:పిన్|కోడ్|ఓటీపీ))"
)
_CODE = (
    r"(?:\b(?:number(?: is)?|(?:order|booking|invoice|reference|ticket)(?: no\.?)?)"
    rf"|{_START}(?:(?:नंबर|नम्बर)(?: है)?|(?:ऑर्डर|बुकिंग|टिकट)(?: नं\.?)?"
    r"|నంబర్|నంబరు|నెంబర్|నెంబరు|(?:ఆర్డర్|బుకింగ్|టికెట్)(?: నం\.?)?))"
)
_PHONE_WORD = (  # for a phone number only: a phone is also something with a price
    r"(?:\b(?:phone|mobile|whatsapp|call(?: us)?(?: on| at)?)(?: number)?(?: is)?"
    rf"|{_START}(?:फ\u093c?ोन|मोबाइल|ఫోన్|మొబైల్))"
)
_RANGE = ("to", "or", "and", "से", "या", "और", "నుండి", "నుంచి", "లేదా")

_SENTENCE_END = re.compile(
    rf"[\n!?।॥]|(?<!\brs)(?<!\bno)(?<!{_START}रु)(?<!{_START}रू)(?<!{_START}नं)(?<!{_START}రూ)(?<!{_START}రు)"
    rf"(?<!{_START}నం)\.(?=\D)",
    re.IGNORECASE,
)
_MONEY_BEFORE = re.compile(_MONEY, re.IGNORECASE)
_CODE_BEFORE = re.compile(rf"(?:{_SURE}|{_CODE})[\s:#]*$", re.IGNORECASE)
_SURE_BEFORE = re.compile(rf"{_SURE}[\s:#]*$", re.IGNORECASE)
_PHONE_BEFORE = re.compile(rf"(?:{_SURE}|{_PHONE_WORD})[\s:#]*$", re.IGNORECASE)
_AFTER_SURE = re.compile(
    rf"\s*(?:(?:(?:{'|'.join(_RANGE)})\s|[-–])\s*[\d,.]*\s*)?(?:{_MONEY}|{_COUNT})", re.IGNORECASE
)
# Otherwise: money anywhere in the rest of the sentence, or a count after the number or its list.
_AFTER = re.compile(
    rf".*?{_MONEY}|(?:(?:{'|'.join(_RANGE)})\s|[-–&\d,.\s])*+{_COUNT}", re.IGNORECASE | re.DOTALL
)


def _in_word(ch: str) -> bool:
    """Python's own word test does not count Indian vowel signs."""
    return ch != "" and (ch in _JOINERS or unicodedata.category(ch)[0] in "LMN")


def _latin(ch: str) -> bool:
    return ch.isascii() and ch.isalpha()


def _phone(number: str) -> bool:
    groups = re.split(r"[^\S\n]|-", number.removeprefix("+"))
    if not all(group.isdecimal() for group in groups):
        return False
    digits = "".join(str(int(ch)) for group in groups for ch in group)
    sizes = [len(group) for group in groups]
    # Two round numbers are a range.
    a_range = len(groups) > 1 and min(sizes) >= 4 and all(int(group) % 100 == 0 for group in groups)
    return (
        _PHONE.fullmatch(("+" if number.startswith("+") else "") + digits) is not None
        and min(sizes) >= 2  # no list of numbers and no date
        and max(sizes) >= 3
        and (digits[0] != "0" or sizes[0] >= 3)
        and not a_range
    )


def _digit_by_digit(number: str, after_code_word: bool) -> str:
    """A phone number, or every group of 6 or more digits, after a code word also one of 5. Anything else
    comes back as it is: a price that is misread does more harm than a code."""
    if _phone(number):
        sign = "+" if number.startswith("+") else ""
        return sign + " ".join(ch for ch in number if ch.isdecimal())

    def read(match: re.Match[str]) -> str:
        code = match[0].removeprefix("+")
        if len(code) <= 8 and int(code) % 1000 == 0:
            return match[0]  # 500000 is an amount without its mark, not a code
        return match[0][: -len(code)] + " ".join(code)

    least = 5 if after_code_word and number.isdecimal() else 6
    return re.sub(rf"(?<!\S)\+?\d{{{least},}}(?!\S)", read, number)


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
                next_two = self._rest[len(word) : len(word) + 2]
                if len(start) == len(word) and word[-1].isdecimal() and next_two[:1] in tuple(".,:/-"):
                    if len(next_two) == 1 and not final:
                        return None
                    if next_two[1:].isdecimal():
                        continue  # the "5" of "Plan 5" is part of 5,000 or 5:30 here
                if len(start) == len(word) and not _in_word(next_two[:1]):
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
        as_written = number, len(number)
        before = unicodedata.normalize("NFC", _SENTENCE_END.split(self._before)[-1])
        sure = number[0] == "+" or bool((_PHONE_BEFORE if _phone(number) else _SURE_BEFORE).search(before))
        said = _digit_by_digit(number, _CODE_BEFORE.search(before) is not None)
        if said == number or _latin(self._before[-1:]) or _latin(after[:1]):
            return as_written
        low, dash, high = number.partition("-")
        if not sure and dash and len(low) == len(high) == 5 and low < high:  # 72350-85400 is rather a range
            return as_written
        if not sure and _MONEY_BEFORE.search(before):
            return as_written
        if end := _SENTENCE_END.search(after):
            after, final = after[: end.start()], True
        text = unicodedata.normalize("NFC", after)
        money = (_AFTER_SURE if sure else _AFTER).match(text)
        if money and (final or money.end() < len(text)):  # at the very end the word may go on
            return as_written
        following = after.split()
        in_range = following and (following[0].casefold() in _RANGE or following[0][0] in "-–")
        # Otherwise it waits for the end of the sentence. That costs no time: the voice gets whole sentences.
        if final or (sure and len(following) > (3 if in_range else 1)):
            return said, len(number)
        return None


def spoken(text: str, words: Sequence[Word], language: Language) -> str:
    return Spoken(words, language).push(text, final=True)


async def speak(
    text: AsyncIterable[str], words: Sequence[Word], language: Language, mark: bool = False
) -> AsyncIterator[str]:
    """The same for a text that comes in pieces. `mark`: with HELD where a word at first has to wait."""
    voice = Spoken(words, language)
    async for piece in text:
        out = voice.push(piece)
        held = mark and voice.waits_after_a_space
        if out or held:
            # LiveKit lets a sentence go when the next one begins. Without the mark a held back word would
            # make the sentence before it later.
            yield out + (HELD if held else "")
    if out := voice.push("", final=True):
        yield out
