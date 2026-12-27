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
# The caller wants no more calls (ca3-d).
ON_THE_LIST = "on_the_list"  # only after the app took the wish
WISH_NOTED = "wish_noted"
NUMBER_HIDDEN = "number_hidden"
PRESS_AGAIN = "press_again"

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
    # NOT CHECKED YET, as every sentence here.
    ON_THE_LIST: {
        "en-IN": (
            "I have put your number on our do-not-call list. We will not phone you again. "
            "Is there anything else?"
        ),
        "hi-IN": (
            "मैंने आपका नंबर अपनी डू-नॉट-कॉल सूची में डाल दिया है। हम आपको दोबारा फ़ोन नहीं करेंगे। क्या आपको और कुछ चाहिए?"
        ),
        "te-IN": ("మీ నంబర్‌ను మా డు-నాట్-కాల్ జాబితాలో చేర్చాను. మేము మీకు మళ్ళీ ఫోన్ చేయము. ఇంకేమైనా కావాలా?"),
    },
    WISH_NOTED: {
        "en-IN": "I have noted that you do not want calls from us. Is there anything else?",
        "hi-IN": "मैंने नोट कर लिया है कि आपको हमारे कॉल नहीं चाहिए। क्या आपको और कुछ चाहिए?",
        "te-IN": "మా నుండి కాల్స్ వద్దని మీరు చెప్పినట్టు నోట్ చేసుకున్నాను. ఇంకేమైనా కావాలా?",
    },
    NUMBER_HIDDEN: {
        "en-IN": "I cannot see your number. Please call again with your number shown, or write to us.",
        "hi-IN": ("मुझे आपका नंबर दिखाई नहीं दे रहा है। कृपया अपना नंबर दिखाते हुए दोबारा कॉल करें, या हमें लिखें।"),
        "te-IN": ("మీ నంబర్ నాకు కనిపించడం లేదు. దయచేసి మీ నంబర్ కనిపించేలా మళ్ళీ కాల్ చేయండి, లేదా మాకు రాయండి."),
    },
    PRESS_AGAIN: {
        "en-IN": "To get no more calls from us, press 9 again.",
        "hi-IN": "अगर आपको हमारे कॉल और नहीं चाहिए, तो 9 दोबारा दबाइए।",
        "te-IN": "మా నుండి ఇకపై కాల్స్ వద్దనుకుంటే, 9 మళ్ళీ నొక్కండి.",
    },
}

# The same sentences when we phoned the person (ca3-c): nobody called us, and nobody is asked to call again.
# NOT CHECKED YET, as every sentence here.
OUTBOUND: dict[str, dict[Language, _Text]] = {
    GOODBYE_LIMIT: {
        "en-IN": "The time for this call is over. Thank you for your time. Goodbye.",
        "hi-IN": "इस कॉल का समय पूरा हो गया है। आपके समय के लिए धन्यवाद। नमस्ते।",
        "te-IN": "ఈ కాల్ సమయం ముగిసింది. మీ సమయానికి ధన్యవాదాలు. నమస్కారం.",
    },
    GOODBYE_SILENCE: {
        "en-IN": "I cannot hear you, so I am ending the call now. Goodbye.",
        "hi-IN": (
            "मुझे आपकी आवाज़ नहीं आ रही है, इसलिए मैं कॉल समाप्त कर रही हूँ। नमस्ते।",
            "मुझे आपकी आवाज़ नहीं आ रही है, इसलिए मैं कॉल समाप्त कर रहा हूँ। नमस्ते।",
        ),
        "te-IN": "మీ మాట నాకు వినిపించడం లేదు, అందుకే కాల్ ముగిస్తున్నాను. నమస్కారం.",
    },
    GOODBYE: {
        "en-IN": "Thank you for your time. Have a good day.",
        "hi-IN": "आपके समय के लिए धन्यवाद। आपका दिन शुभ हो।",
        "te-IN": "మీ సమయానికి ధన్యవాదాలు. మీ రోజు శుభంగా ఉండాలి.",
    },
}


def phrase(key: str, language: Language, gender: Gender, outbound: bool = False) -> FixedLine:
    text = (OUTBOUND if outbound and key in OUTBOUND else PHRASES)[key][language]
    if isinstance(text, tuple):
        text = text[0] if gender == "female" else text[1]
    return FixedLine(key, text, language)
