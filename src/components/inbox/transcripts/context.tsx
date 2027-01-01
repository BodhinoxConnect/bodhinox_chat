'use client';

// What the voice notes of the open chat have been written out as (v1.5-a). Null, the default: the switch is off or the chat
// is not loaded, and <VoiceTranscript> renders nothing.

import { createContext, useContext } from 'react';
import type { TranscriptView } from '@/lib/ai/transcribe/repo';

export interface ThreadTranscripts {
  conversationId: string;
  byMessage: ReadonlyMap<string, TranscriptView>;
  canTranscribe: boolean;
  canTranslate: boolean;
  /** Asks for one voice note to be written out; an InboxTranscripts key when it was refused. */
  request: (messageId: string) => Promise<'limit' | 'memberLimit' | 'notAvailable' | 'requestFailed' | null>;
}

const VoiceTranscriptsContext = createContext<ThreadTranscripts | null>(null);
export const VoiceTranscriptsProvider = VoiceTranscriptsContext.Provider;
export const useVoiceTranscripts = () => useContext(VoiceTranscriptsContext);
