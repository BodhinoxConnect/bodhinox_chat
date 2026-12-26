"""What the voice gets instead of the written text (ca2-d)."""

import json
import random
import re
from pathlib import Path

import pytest

from voice_service import spoken as module
from voice_service.engine.base import LANGUAGES, Word
from voice_service.spoken import HELD, Spoken, speak, spoken

WORDS = (
    Word("Asha", {"hi-IN": "आशा", "te-IN": "ఆశా"}),
    Word("Asha Traders", {"hi-IN": "आशा ट्रेडर्स", "te-IN": "ఆశా ట్రేడర్స్", "en-IN": "Aasha Traders"}),
    Word("Asha Traders Gold", {}),
    Word("Dr. Rao", {"hi-IN": "डॉक्टर राव", "en-IN": "Doctor Rao"}),
    Word("Ravi", {"hi-IN": "रवि", "en-IN": "Ruh vee"}),
    Word("रवि", {"hi-IN": "रवी"}),
    Word("రవి", {"te-IN": "రవీ"}),
    Word("3M Store", {"en-IN": "Three em store"}),
)
TABLE = json.loads((Path(__file__).parent / "spoken_table.json").read_text(encoding="utf-8"))

READ = [  # text, how it is said
    ("PIN 500081", "PIN 5 0 0 0 8 1"),
    ("Your PIN code is 500081.", "Your PIN code is 5 0 0 0 8 1."),
    ("Call 98765 43210 now", "Call 9 8 7 6 5 4 3 2 1 0 now"),
    ("Call +91 98765-43210", "Call +9 1 9 8 7 6 5 4 3 2 1 0"),
    ("Call 040-23456789, please", "Call 0 4 0 2 3 4 5 6 7 8 9, please"),
    ("1800-123-4567", "1 8 0 0 1 2 3 4 5 6 7"),
    ("order #50008123 is ready", "order #5 0 0 0 8 1 2 3 is ready"),
    ("The fee is ₹500, PIN code 500081", "The fee is ₹500, PIN code 5 0 0 0 8 1"),
    ("For the price call 98765 43210 today", "For the price call 9 8 7 6 5 4 3 2 1 0 today"),
    ("Reach +91 98765 43210 for the fees", "Reach +9 1 9 8 7 6 5 4 3 2 1 0 for the fees"),
    ("Your booking 63313 is ready", "Your booking 6 3 3 1 3 is ready"),
    ("Order no. 50081 is ready", "Order no. 5 0 0 8 1 is ready"),
    ("आपका ओटीपी 45321 है", "आपका ओटीपी 4 5 3 2 1 है"),
    ("ऑर्डर नं. 50081", "ऑर्डर नं. 5 0 0 8 1"),
    ("మీ బుకింగ్ నంబర్ 63313", "మీ బుకింగ్ నంబర్ 6 3 3 1 3"),
    ("వారు వస్తారు. 500081 మా పిన్", "వారు వస్తారు. 5 0 0 0 8 1 మా పిన్"),
    ("ధర తెలుసు వస్తారు. 500081 మా పిన్", "ధర తెలుసు వస్తారు. 5 0 0 0 8 1 మా పిన్"),
    ("Fees: ask the guru. गुरु. 500081 here", "Fees: ask the guru. गुरु. 5 0 0 0 8 1 here"),
    ("आपका पिन कोड 500081 है।", "आपका पिन कोड 5 0 0 0 8 1 है।"),
    ("पिन ५०००८१ है", "पिन ५ ० ० ० ८ १ है"),
    ("మీ పిన్ 500081కి పంపాము", "మీ పిన్ 5 0 0 0 8 1కి పంపాము"),
    ("It costs ₹500. Order 500081", "It costs ₹500. Order 5 0 0 0 8 1"),
]
KEPT = [
    "₹50000", "₹ 45500", "₹12,50,000", "Rs. 45500", "Rs.45500", "Rs45500", "INR 45500", "$45500", "45500/-",
    "45500 rupees", "45500 रुपये", "45500 रु", "रु. 45500", "45500 రూపాయలు", "45500రూపాయలు", "రూ. 45500",
    "12345 लाख", "12345 करोड़", "12345 लाख".replace("लाख", "లక్షలు"), "12345%", "12345 percent", "12345 km",
    "2027", "15/03/2026", "15-03-2026", "2026-03-15", "12 June 2026", "5:30", "10:30:45", "12345.678",
    "3.14159", "12,34,567", "1,234,567.89", "50000", "The price is 45999", "कीमत 45999 है", "ధర 45999",
    "The fee is 12500 per month", "कुल 12599", "65000-75000", "45500 to 52500 rupees", "45500 से 52500 रुपये",
    "45500 నుండి 52500 రూపాయలు", "₹45500 to 52500", "45500 - ₹52500", "45500–52500 rupees", "60 70 80 90 10",
    "2345 6789", "flight AB12345", "12345th", "08-03-2026 10", "2026-03-15T10:30", "5 to 6", "+", "a + b",
    # a currency sign directly before always wins
    "केवल₹45500", "सुमारे₹455001", "సుమారు₹455001", "only₹455001", "MRP₹455001", "code ₹455001", "PIN₹45500",
    "రు. 455001", "455001 రు.", "455001 రు. మాత్రమే", "455001రు", "रु. 455001", "455001 रु. मात्र",
    # 5 digits without a code word
    "45500", "45999, right?", "phone 15999", "मोबाइल 15999",
    "45500 మంది", "72350-85400", "pay 45500 now", "call me 45500",
    # 6 digits with a word about money or a count
    "455001 is the monthly price", "455001 मासिक वेतन", "सैलरी 455001", "ఖరీదు 455001", "రేటు 455001",
    "MRP 455001",
    "455001 डॉलर", "455001 is what your order costs", "455001 or 520001 rupees",
    "455001, 520001 and 610001 rupees",
    "fees of 455001 or 520001", "65450-72350 is the fee", "price of order 455001", "455001 people",
    "455001 sqft", "455001 sq ft", "455001 kms", "455001 लोग", "455001 మంది", "455001 or 520001 people",
    "455001, 520001 and 610001 customers", "455001 to 520001 kms", "PIN 45500 rupees", "OTP 45500 people",
]  # fmt: skip
MIXED = [
    "Namaste, welcome to Asha Traders. Ravi and Raviteja sell 3M Store tape at ₹1,250.50; order 500081.",
    "Asha Traders Gold, asha traders, ASHA. Dr. Rao sits at 5:30, call 98765 43210 or +91 98765 43211!",
    "नमस्ते, Asha Traders में रवि और रविवार। 45500 से 52500 रुपये, पिन 500081, 15/03/2026 को।",
    "రవి, రవికి Asha లో 45500 రూపాయలు. పిన్ 500081 కి 12.5 లక్షల లోన్\nఫోన్ 040 2345 6789",
    "",
    " ",
    "5",
]


@pytest.mark.parametrize("text, said", READ)
def test_a_code_or_phone_number_is_read_digit_by_digit(text, said):
    assert spoken(text, (), "en-IN") == said


@pytest.mark.parametrize("text", KEPT)
def test_amounts_dates_times_decimals_and_short_numbers_stay(text):
    for whole in (text, f"It is {text}.", f"हाँ {text} है। ठीक", f"{text}\nNext"):
        assert spoken(whole, (), "en-IN") == whole


@pytest.mark.parametrize(
    "text, language, said",
    [
        ("Asha Traders and asha", "hi-IN", "आशा ट्रेडर्स and आशा"),
        ("ASHA TRADERS, open", "en-IN", "Aasha Traders, open"),
        ("ASHA is here", "en-IN", "ASHA is here"),  # no spelling for this language
        ("Asha Traders Gold", "hi-IN", "Asha Traders Gold"),  # the longest word wins, also without a spelling
        ("Ravi, Raviteja, Ravi2 and Gravi", "en-IN", "Ruh vee, Raviteja, Ravi2 and Gravi"),
        ("रवि रविवार रवि।", "hi-IN", "रवी रविवार रवी।"),
        ("రవి రవికి రవి\u200cకి", "te-IN", "రవీ రవికి రవి\u200cకి"),
        ("रवि", "hi-IN", "रवी"),  # one pass: what was put in is not read again
        ("Dr. Rao", "en-IN", "Doctor Rao"),
        ("Ravi ₹12,50,000", "hi-IN", "रवि ₹12,50,000"),
    ],
)
def test_a_listed_word_is_said_as_the_workspace_wrote_it(text, language, said):
    assert spoken(text, WORDS, language) == said


def _pieces(text: str, cuts: list[int]) -> str:
    voice, edges = Spoken(WORDS, _pieces.language), [0, *cuts, len(text)]
    return "".join(voice.push(text[a:b]) for a, b in zip(edges, edges[1:], strict=False)) + voice.push(
        "", True
    )


DIGIT_WORDS = (Word("Plan 5", {"en-IN": "Plan five"}), Word("Shop 5", {"en-IN": "Shop five"}))


@pytest.mark.parametrize(
    "text, said",
    [
        ("Plan 5,000 rupees", "Plan 5,000 rupees"),
        ("Shop 5:30", "Shop 5:30"),
        ("Plan 5.5 or Plan 5/6 or Plan 5-6", "Plan 5.5 or Plan 5/6 or Plan 5-6"),
        ("Plan 5, Shop 5: yes. Plan 5.", "Plan five, Shop five: yes. Plan five."),
        ("Plan 50", "Plan 50"),
    ],
)
def test_a_listed_word_with_a_digit_takes_no_part_of_a_number(text, said):
    assert spoken(text, DIGIT_WORDS, "en-IN") == said
    for a in range(len(text)):
        for b in range(a, len(text)):
            voice = Spoken(DIGIT_WORDS, "en-IN")
            parts = (voice.push(text[:a]), voice.push(text[a:b]), voice.push(text[b:], final=True))
            assert "".join(parts) == said


@pytest.mark.parametrize("language", LANGUAGES)
def test_every_split_gives_the_same_as_the_whole_text(language):
    _pieces.language = language
    chance = random.Random(7)
    texts = [
        *MIXED,
        *KEPT,
        *(text for text, _ in READ),
        *(" ".join(chance.sample(KEPT, 4)) for _ in range(40)),
    ]
    texts += [
        " ".join((chance.choice(READ)[0], chance.choice(MIXED), chance.choice(KEPT))) for _ in range(40)
    ]
    for text in texts:
        whole = spoken(text, WORDS, language)
        assert _pieces(text, list(range(1, len(text)))) == whole, text
        for cut in range(len(text) + 1):
            assert _pieces(text, [cut]) == whole, (text, cut)
        for _ in range(20):
            cuts = sorted(chance.sample(range(len(text) + 1), min(len(text), chance.randint(1, 8))))
            assert _pieces(text, cuts) == whole, (text, cuts)


def test_two_cuts_at_every_place_give_the_same():
    _pieces.language = "en-IN"
    for text in MIXED[:2]:
        whole = spoken(text, WORDS, "en-IN")
        for first in range(len(text)):
            for second in range(first, len(text)):
                assert _pieces(text, [first, second]) == whole


def test_nothing_is_held_back_without_a_reason():
    voice = Spoken(WORDS, "en-IN")
    assert voice.push("We are open today. W") == "We are open today. W"
    assert voice.push("e have 5 rooms. 5") == "e have 5 rooms. 5", (
        "the first digit shows that a sentence ended"
    )
    assert voice.push("0008") == ""
    assert voice.push("1. T") == " 0 0 0 8 1. T"
    assert voice.push(" R") == " ", "it may become Ravi"
    assert voice.push("oom") == "Room"


async def test_a_held_back_word_is_announced_only_after_a_space():
    async def text():
        for piece in ("Open. ", "R", "a", "vi (R", "avi) asha.a", "sha"):
            yield piece

    got = [piece async for piece in speak(text(), WORDS, "en-IN", mark=True)]
    assert got[:3] == ["Open. ", HELD, HELD] and "".join(got).count(HELD) == 2
    assert HELD not in "".join([piece async for piece in speak(text(), WORDS, "en-IN")])
    assert "".join(got).replace(HELD, "") == "Open. Ruh vee (Ruh vee) asha.asha"


async def test_an_error_speaks_the_original_text_and_logs_only_a_code(monkeypatch, caplog):
    async def text():
        for piece in ("Order 50", "0081 for Marked", " Ravi. Order 600", "001 too"):
            yield piece

    def broken(number: str, after_code_word: bool) -> str:
        raise RuntimeError("Marked error")

    monkeypatch.setattr(module, "_digit_by_digit", broken)
    assert "".join([piece async for piece in speak(text(), WORDS, "en-IN")]) == (
        "Order 500081 for Marked Ravi. Order 600001 too"
    )
    assert spoken("Marked 500081", (), "en-IN") == "Marked 500081"
    assert spoken("Marked", (None,), "en-IN") == "Marked"  # type: ignore[arg-type]
    assert "code=spoken_failed" in caplog.text
    assert "Marked" not in caplog.text and "500081" not in caplog.text


@pytest.mark.parametrize("language", LANGUAGES)
def test_the_listening_table_and_our_part_of_it(language):
    """NOT CHECKED YET by ear: this shows only that we change the codes and nothing else."""
    rows = TABLE[language]
    assert len(rows) == len({row["text"] for row in rows}) == 200
    assert sum("112" in row["text"] for row in rows) >= 2
    assert {row["kind"] for row in rows} == {"number", "amount", "date", "time", "code"}
    for row in rows:
        assert (row["kind"] == "code") == ("spoken" in row)
        assert spoken(row["text"], (), language) == row.get("spoken", row["text"])
        if row["kind"] == "code":
            assert not re.search(r"\d{2}", row["spoken"])


def test_the_sounds_never_land_in_the_repository(tmp_path):
    from speak_table import ROOT, outside

    assert outside(str(tmp_path)) == tmp_path.resolve()
    for inside in (ROOT, ROOT / "services" / "sounds"):
        with pytest.raises(SystemExit):
            outside(str(inside))
