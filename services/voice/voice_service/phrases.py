"""The fixed sentences (design 3.15). Code speaks them, never the model.

NOT CHECKED YET: a native speaker must read every Hindi and Telugu sentence before the pilot. Where a Hindi
verb shows who speaks, there is one form for a woman's voice and one for a man's.
"""

from .engine.base import FixedLine, Language
from .voices import Gender

STILL_THERE = "still_there"
GOODBYE_LIMIT = "goodbye_limit"
GOODBYE_SILENCE = "goodbye_silence"
SORRY = "sorry"
LINE_DROPPED = "line_dropped"
GOODBYE = "goodbye"

# A text, or (for a woman's voice, for a man's voice).
_Text = str | tuple[str, str]

PHRASES: dict[str, dict[Language, _Text]] = {
    STILL_THERE: {
        "en-IN": "Are you still there?",
        "hi-IN": "क्या आप लाइन पर हैं?",
        "te-IN": "మీరు లైన్‌లో ఉన్నారా?",
    },
    GOODBYE_LIMIT: {
        "en-IN": "The time for this call is over. Thank you for calling. Goodbye.",
        "hi-IN": "इस कॉल का समय पूरा हो गया है। कॉल करने के लिए धन्यवाद। नमस्ते।",
        "te-IN": "ఈ కాల్ సమయం ముగిసింది. కాల్ చేసినందుకు ధన్యవాదాలు. నమస్కారం.",
    },
    GOODBYE_SILENCE: {
        "en-IN": "I cannot hear you, so I am ending the call now. Please call again. Goodbye.",
        "hi-IN": (
            "मुझे आपकी आवाज़ नहीं आ रही है, इसलिए मैं कॉल समाप्त कर रही हूँ। कृपया दोबारा कॉल करें। नमस्ते।",
            "मुझे आपकी आवाज़ नहीं आ रही है, इसलिए मैं कॉल समाप्त कर रहा हूँ। कृपया दोबारा कॉल करें। नमस्ते।",
        ),
        "te-IN": ("మీ మాట నాకు వినిపించడం లేదు, అందుకే కాల్ ముగిస్తున్నాను. దయచేసి మళ్ళీ కాల్ చేయండి. నమస్కారం."),
    },
    SORRY: {
        "en-IN": "Sorry, something went wrong on our side.",
        "hi-IN": "माफ़ कीजिए, हमारी तरफ़ से कुछ गड़बड़ी हो गई है।",
        "te-IN": "క్షమించండి, మా వైపు ఏదో సమస్య వచ్చింది.",
    },
    LINE_DROPPED: {
        "en-IN": "Sorry, the line dropped for a moment. Please say again what you said.",
        "hi-IN": "माफ़ कीजिए, लाइन कुछ देर के लिए कट गई थी। कृपया अपनी बात दोबारा बताइए।",
        "te-IN": "క్షమించండి, లైన్ కొద్దిసేపు కట్ అయింది. దయచేసి మీరు చెప్పింది మళ్ళీ చెప్పండి.",
    },
    GOODBYE: {
        "en-IN": "Thank you for calling. Have a good day.",
        "hi-IN": "कॉल करने के लिए धन्यवाद। आपका दिन शुभ हो।",
        "te-IN": "కాల్ చేసినందుకు ధన్యవాదాలు. మీ రోజు శుభంగా ఉండాలి.",
    },
}


def phrase(key: str, language: Language, gender: Gender) -> FixedLine:
    text = PHRASES[key][language]
    if isinstance(text, tuple):
        text = text[0] if gender == "female" else text[1]
    return FixedLine(key, text, language)
