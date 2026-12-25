// Dictation into the composer (v1.3-g): the browser's own speech recognition, where it has one
// (SpeechRecognition, webkitSpeechRecognition in Chrome, Edge and Safari; nothing in Firefox). Some browsers
// send the audio to their maker's speech service, which the button's hint says. Our servers get no audio;
// only finished phrases reach the draft.

interface RecognitionResult { isFinal: boolean; 0: { transcript: string } }
export interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export type RecognitionConstructor = new () => Recognition;

/** The browser's recogniser, or null (also on the server). */
export function speechRecognition(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface Dictation {
  /** Asks for the last phrase, then ends. */
  stop: () => void;
  /** Ends at once; nothing more is reported (the composer is gone or shows another chat). */
  dispose: () => void;
}

/** Starts listening. `onEnd` runs once when it stops; `onError` gets 'denied' or 'failed' (never for silence). */
export function startDictation(Recogniser: RecognitionConstructor, opts: {
  lang: string;
  onText: (text: string) => void;
  onEnd: () => void;
  onError: (error: "denied" | "failed") => void;
}): Dictation {
  const recognition = new Recogniser();
  recognition.lang = opts.lang;
  recognition.continuous = true;
  recognition.interimResults = false;
  recognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const text = result.isFinal ? result[0].transcript.trim() : "";
      if (text) opts.onText(text);
    }
  };
  recognition.onerror = ({ error }) => {
    if (error === "not-allowed" || error === "service-not-allowed") opts.onError("denied");
    else if (error !== "no-speech" && error !== "aborted") opts.onError("failed");
  };
  recognition.onend = () => opts.onEnd();
  try {
    recognition.start();
  } catch {
    opts.onError("failed");
    opts.onEnd();
  }
  return {
    stop: () => recognition.stop(),
    dispose: () => {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.abort();
    },
  };
}

/** The draft with a dictated phrase added at the end. */
export const appendPhrase = (draft: string, phrase: string) => draft + (draft && !/\s$/.test(draft) ? " " : "") + phrase;
