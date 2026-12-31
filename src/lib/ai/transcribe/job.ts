// 'ai.transcribe_audio': writes out one customer voice note. Reads the message again first, so a deleted message, a second
// run or an older request ends without a provider call, and so does a switch turned off meanwhile. Sends nothing to anyone.
// Retries are metered once (the source key is the job). Only codes are logged or thrown: the queue stores a thrown message,
// and a database error can carry the row it was writing.

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { logAiEvent } from '../log';
import { loadMessageMedia } from '@/lib/media/load-message-media';
import { transcribeAudio, TranscribeError, type Transcript, type TranscribeErrorCode } from './index';
import { parseTranscribePayload } from './job-contract';
import { finishTranscript, transcriptsAvailable, type TranscriptOutcome } from './repo';

export async function handleTranscribeAudioJob(
  accountId: string,
  payload: Record<string, unknown>,
  meta: { attempts: number; maxAttempts: number; jobId: string },
): Promise<void> {
  const input = parseTranscribePayload(payload);
  if (!input) {
    logAiEvent({ feature: 'transcribe', reason: 'invalid_payload', accountId });
    return;
  }
  const { messageId, request } = input;
  const loaded = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ media_url: string | null; conversation_id: string; requested_by: string | null }[]>`
      SELECT m.media_url, m.conversation_id::text AS conversation_id, tr.requested_by::text AS requested_by
      FROM message_transcripts tr JOIN messages m ON m.account_id=tr.account_id AND m.id=tr.message_id
      WHERE tr.account_id=${accountId}::uuid AND tr.message_id=${messageId}::uuid AND tr.status='pending' AND tr.requests=${request}::int
        AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL`;
    return row ? { ...row, available: await transcriptsAvailable(tx, accountId) } : null;
  }, getWorkerPrisma());
  if (!loaded) return;

  const store = async (outcome: TranscriptOutcome) => {
    try {
      await finishTranscript(accountId, messageId, request, outcome);
    } catch (error) {
      logAiEvent({ feature: 'transcribe', reason: 'store_failed', accountId, error });
      throw new Error('Voice note transcript not stored');
    }
  };
  const fail = async (code: TranscribeErrorCode) => {
    await store({ status: 'failed', errorCode: code });
    logAiEvent({ feature: 'transcribe', reason: code, accountId });
  };
  if (!loaded.available) return fail('switched_off');
  if (!loaded.media_url) return fail('media_missing');

  let result: Transcript;
  try {
    const bytes = await loadMessageMedia(accountId, loaded.media_url);
    result = await transcribeAudio({ accountId, sourceKey: `task:${meta.jobId}`, bytes, conversationId: loaded.conversation_id, memberId: loaded.requested_by });
  } catch (error) {
    // Anything that is not a TranscribeError is ours (a database error): worth a retry, and never shown as it is.
    const known = error instanceof TranscribeError ? error : new TranscribeError('unavailable');
    if (!known.transient || meta.attempts >= meta.maxAttempts) return fail(known.code);
    throw new Error(`Voice note not written out: ${known.code}`);
  }
  await store({ ...result, status: result.text ? 'ready' : 'empty' });
}
