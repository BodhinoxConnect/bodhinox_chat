// The 'ai.transcribe_audio' and 'ai.voice_followup' job contracts, shared by the enqueue and the jobs. Payloads hold ids only.

export const AI_TRANSCRIBE_JOB = 'ai.transcribe_audio';
export const TRANSCRIBE_MAX_ATTEMPTS = 3;
/** How often one voice note may be asked for (message_transcripts.requests CHECK). */
export const MAX_TRANSCRIBE_REQUESTS = 5;
/** A note still pending after this long is shown as failed and may be asked for again (its worker is gone). */
export const STALE_PENDING_MINUTES = 30;

export interface TranscribeJobPayload { messageId: string; conversationId: string; request: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The payload, or null when it is not one. Keys it does not know are ignored, so later jobs may carry more. */
export function parseTranscribePayload(payload: Record<string, unknown> | null | undefined): TranscribeJobPayload | null {
  const { messageId, conversationId, request } = payload ?? {};
  if (typeof messageId !== 'string' || !UUID.test(messageId) || typeof conversationId !== 'string' || !UUID.test(conversationId)
    || typeof request !== 'number' || !Number.isInteger(request) || request < 1 || request > MAX_TRANSCRIBE_REQUESTS) return null;
  return { messageId, conversationId, request };
}

/** v1.5-b: lets the bots answer a voice note once its text is ready (src/lib/ai/voice-follow-up.ts). */
export const VOICE_FOLLOWUP_JOB = 'ai.voice_followup';
/** How long a chat waits for the text. After that the note is left for a person. */
export const VOICE_DEADLINE_MS = 180_000;
export const VOICE_FOLLOWUP_MAX_ATTEMPTS = 3;
/** One follow-up per voice note, ever. */
export const voiceFollowUpKey = (messageId: string): string => `voice-followup:${messageId}`;

export interface VoiceFollowUpPayload {
  conversationId: string;
  messageId: string;
  /** Meta's id of the voice note. */
  inboundMessageId: string;
  configOwnerUserId: string;
  requireHandoffOnUnavailable: boolean;
}

/** The payload, or null when it is not one. */
export function parseVoiceFollowUpPayload(payload: Record<string, unknown> | null | undefined): VoiceFollowUpPayload | null {
  const { conversationId, messageId, inboundMessageId, configOwnerUserId, requireHandoffOnUnavailable } = payload ?? {};
  if (typeof conversationId !== 'string' || !UUID.test(conversationId) || typeof messageId !== 'string' || !UUID.test(messageId)
    || typeof configOwnerUserId !== 'string' || !UUID.test(configOwnerUserId)
    || typeof inboundMessageId !== 'string' || !inboundMessageId || inboundMessageId.length > 256
    || typeof requireHandoffOnUnavailable !== 'boolean') return null;
  return { conversationId, messageId, inboundMessageId, configOwnerUserId, requireHandoffOnUnavailable };
}
