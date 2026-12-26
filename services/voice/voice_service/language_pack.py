"""How the model writes amounts, times, dates and codes, and how it speaks politely, per language (ca2-d).

The voice reads numbers by itself, but only when they are written as in print. The prompt gets only the lines
of the languages of the call.

NOT CHECKED YET: a native speaker must read every Hindi and Telugu word here before the pilot.
"""

from collections.abc import Sequence

from .engine.base import Language
from .voices import Gender

_NUMBERS = (
    "Write an amount always with ₹ and Indian commas, a time in 12 hours with the part of the day, and a "
    "date with the month as a word. Write a postal code, an order number or a phone number as digits only, "
    "without commas or spaces."
)
_NO_GUESS = "Never guess whether the caller is a man or a woman."

# A text, or (for a woman's voice, for a man's voice), as in phrases.py.
_LINES: dict[Language, str | tuple[str, str]] = {
    "en-IN": 'In English write "₹12,50,000", "5:30 in the evening" and "12 June 2026". While you look '
    'something up, say "One moment, let me check."',
    "hi-IN": (
        'In Hindi write "₹12,50,000", "शाम 5:30 बजे" and "12 जून 2026". Say जी after a name. While you look '
        'something up, say "एक मिनट, मैं देखती हूँ।"',
        'In Hindi write "₹12,50,000", "शाम 5:30 बजे" and "12 जून 2026". Say जी after a name. While you look '
        'something up, say "एक मिनट, मैं देखता हूँ।"',
    ),
    "te-IN": 'In Telugu write "₹12,50,000", "సాయంత్రం 5:30 గంటలకు" and "12 జూన్ 2026". Say గారు after a name. '
    'While you look something up, say "ఒక్క నిమిషం, చూస్తాను."',
}


def speaking_lines(languages: Sequence[Language], gender: Gender) -> list[str]:
    texts = (_LINES[language] for language in languages)
    own = [text if isinstance(text, str) else text[0 if gender == "female" else 1] for text in texts]
    return [_NUMBERS, *own, _NO_GUESS]
