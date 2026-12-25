// What a written-out voice note looks like to the bots (v1.5-b). Pure: no database, no logging. The text is untrusted
// customer content, like a typed message.
import { consentKeyword, type CustomConsentKeywords } from '@/lib/contacts/consent'

/** Marks a voice note in the history the model reads. */
export const VOICE_NOTE_PREFIX = '[Voice note] '

export const stripVoiceNotePrefix = (text: string): string =>
  text.startsWith(VOICE_NOTE_PREFIX) ? text.slice(VOICE_NOTE_PREFIX.length) : text

/** The words without punctuation around them: speech to text writes "Price.", and the keyword "price" must match it. */
export const spokenText = (text: string): string => text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '')

/**
 * The text the bots may act on, or null to leave the note to a person: fewer than two letters or digits (two, so short
 * Korean words work), or only a STOP or START word. A guess by speech to text never changes consent, and no bot answers it.
 */
export function usableTranscript(text: string | null | undefined, custom?: CustomConsentKeywords | null): string | null {
  const spoken = spokenText(text ?? '')
  if ((spoken.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2) return null
  return consentKeyword(spoken, custom) ? null : spoken
}
