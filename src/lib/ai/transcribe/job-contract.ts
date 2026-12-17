// The 'ai.transcribe_audio' job contract, shared by the enqueue and the job. Payloads hold ids only.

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
