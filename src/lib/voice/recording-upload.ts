/**
 * The upload address for one call's recording (ca1-b, design 4.10), and the check of what was uploaded. The storage key
 * is built from the token's workspace and the row's id, never from the request. The address is a credential: never log it.
 */
import { z } from 'zod';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { privateObjectSize, privateUploadUrl, storageConfigured } from '@/lib/storage/server';
import { lockCallAndToken, type LockedCall, type LockedToken, type TokenRef, type VoiceAction } from './call-tokens';
import { outsideVoiceGate, VoiceRefusal } from './internal-http';

const UPLOAD_SECONDS = 600;
/** Told to the voice service by `session` and enforced here. */
export const RECORDING_MAX_BYTES = 16_777_216;

export const recordingUrlSchema = z.strictObject({
  content_type: z.literal('audio/ogg'),
  bytes: z.int().min(1).max(RECORDING_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RecordingUrlBody = z.infer<typeof recordingUrlSchema>;
export type RecordingStatus = 'none' | 'pending' | 'ready' | 'failed';

/** The call and its token, locked in that order, or the refusal of 3.4 thrown (which rolls the transaction back). */
export async function lockOrRefuse(tx: TenantTransaction, ref: TokenRef, action: VoiceAction): Promise<{ call: LockedCall; token: LockedToken }> {
  const locked = await lockCallAndToken(tx, ref, action);
  if (!locked.ok) throw new VoiceRefusal(locked.status, locked.code);
  return locked;
}

/** One row and one key per call; a repeat gets a new address for the same key until the recording is ready. */
export async function createRecordingUpload(ref: TokenRef, body: RecordingUrlBody): Promise<{
  upload_url: string; headers: Record<string, string>; expires_at_ms: number;
}> {
  const row = await withTenant({ accountId: ref.accountId, role: 'owner' }, async (tx) => {
    const { call } = await lockOrRefuse(tx, ref, 'recording');
    const [settings] = await tx.$queryRaw<{ recording_mode: string }[]>`SELECT recording_mode FROM voice_settings
      WHERE account_id = ${ref.accountId}::uuid`;
    // Without a settings row nobody confirmed that callers are told about recording.
    if (settings?.recording_mode !== 'on') throw new VoiceRefusal(409, 'recording_off');
    if (!storageConfigured()) throw new VoiceRefusal(503, 'storage_unavailable');
    const [saved] = await tx.$queryRaw<{ id: string; expires_ms: number }[]>`
      INSERT INTO voice_call_recordings(account_id, call_id, mime_type, byte_size, upload_expires_at)
      VALUES(${ref.accountId}::uuid, ${call.id}::uuid, ${body.content_type}, ${body.bytes}::bigint, now() + make_interval(secs => ${UPLOAD_SECONDS}::int))
      ON CONFLICT (account_id, call_id) WHERE call_id IS NOT NULL DO UPDATE
        SET status = 'pending', mime_type = EXCLUDED.mime_type, byte_size = EXCLUDED.byte_size, upload_expires_at = EXCLUDED.upload_expires_at
        WHERE voice_call_recordings.status <> 'ready'
      RETURNING id::text AS id, floor(extract(epoch FROM upload_expires_at) * 1000)::float8 AS expires_ms`;
    if (!saved) throw new VoiceRefusal(409, 'recording_done');
    return saved;
  }, getWorkerPrisma());
  // After the commit: an address must never exist without the row that lets the retention sweep find its file.
  const { url, headers } = await privateUploadUrl(voiceRecordingKey(ref.accountId, row.id),
    { contentType: body.content_type, bytes: body.bytes, sha256: body.sha256, expiresIn: UPLOAD_SECONDS });
  return { upload_url: url, headers, expires_at_ms: Number(row.expires_ms) };
}

/** What storage held for a pending recording, and the row it was asked about. */
export interface UploadCheck { recordingId: string; declared: number; complete: boolean }

/**
 * Asks storage for the size, outside any transaction (3 s at most). null: nothing pending to decide, or storage gave no
 * answer, so the row stays pending and the retention sweep settles it.
 */
export async function checkUpload(ref: TokenRef): Promise<UploadCheck | null> {
  const row = await withTenant({ accountId: ref.accountId, role: 'owner' }, async (tx) => {
    const { call } = await lockOrRefuse(tx, ref, 'finish');
    const [found] = await tx.$queryRaw<{ id: string; byte_size: number | null }[]>`
      SELECT id::text AS id, byte_size::int AS byte_size FROM voice_call_recordings
      WHERE account_id = ${ref.accountId}::uuid AND call_id = ${call.id}::uuid AND status = 'pending'`;
    return found;
  }, getWorkerPrisma());
  if (!row || row.byte_size === null) return null;
  // The failure is caught inside: after the wait the request must have its gate place back before it goes on.
  const size = await outsideVoiceGate(() => privateObjectSize(voiceRecordingKey(ref.accountId, row.id)).catch(() => 'no_answer' as const));
  return size === 'no_answer' ? null : { recordingId: row.id, declared: row.byte_size, complete: size === row.byte_size };
}

/**
 * Moves the call's recording forwards only: a pending one becomes ready or failed by what storage holds, whatever the
 * service reported. Without a check it stays as it is. The checked row and size are named again, so a new upload address
 * asked for while storage answered wins. Returns the stored status.
 */
export async function settleRecording(tx: TenantTransaction, accountId: string, callId: string, check: UploadCheck | null): Promise<RecordingStatus> {
  if (check) await tx.$executeRaw`UPDATE voice_call_recordings
    SET status = ${check.complete ? 'ready' : 'failed'}, ready_at = CASE WHEN ${check.complete}::boolean THEN now() END
    WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND id = ${check.recordingId}::uuid
      AND status = 'pending' AND byte_size = ${check.declared}::bigint`;
  const [row] = await tx.$queryRaw<{ status: RecordingStatus }[]>`SELECT status FROM voice_call_recordings
    WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid`;
  return row?.status ?? 'none';
}
