// v2.0-e one 5-second piece of a call recording. 404 while WHATSAPP_CALL_RECORDING_ENABLED is off.
// PUT /api/calls/[id]/recording/chunks/[index]  application/octet-stream, at most 256 KiB, Content-Length required: only the
//     member who started the recording, during the call and for 2 minutes after it. 200 { stored, next } (a chunk sent twice
//     is stored once) | 409 { code: 'out_of_order', next } | 413 { code: 'too_large' } | 404.
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { tenantOf } from '@/lib/audience/http';
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { MAX_CHUNK_BYTES, RECORDING_CHUNK_LIMIT } from '@/lib/calls/recording-limits';
import { RecordingError, storeChunk } from '@/lib/calls/recordings';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callId, json, memberOf, notFound } from '../../../../_lib/guard';
import { recordingFailure } from '../../../../_lib/recording';

export const runtime = 'nodejs';

export async function PUT(request: Request, { params }: { params: Promise<{ id: string; index: string }> }) {
  if (!callRecordingEnabled()) return notFound();
  try {
    // The steps of callGuard with the chunk limit: a recording sends 12 of these a minute.
    const ctx = await requireRole('agent');
    await assertMutation(request, await requireSession(request));
    await requirePermission(tenantOf(ctx), 'calls.use');
    const limit = await checkRateLimit(`calls:recording-chunk:${ctx.userId}`, RECORDING_CHUNK_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    const { index } = await params;
    if (!/^\d{1,4}$/.test(index) || request.headers.get('content-type') !== 'application/octet-stream') throw new RecordingError('invalid', 400);
    const length = request.headers.get('content-length');
    if (!length || !/^\d+$/.test(length) || Number(length) > MAX_CHUNK_BYTES) throw new RecordingError('too_large', 413);
    const bytes = await readBoundedBody(request, MAX_CHUNK_BYTES).catch((error: unknown) => {
      throw error instanceof BodyTooLargeError ? new RecordingError('too_large', 413) : error;
    });
    return json(await storeChunk(memberOf(ctx), id, Number(index), bytes));
  } catch (error) {
    return recordingFailure(error);
  }
}
