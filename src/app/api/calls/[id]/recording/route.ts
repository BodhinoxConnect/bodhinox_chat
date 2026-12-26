// v2.0-e the recording of one call. 404 while WHATSAPP_CALL_RECORDING_ENABLED is off (before the session is read).
// POST   /api/calls/[id]/recording { mime_type, manual? }  the member on the live call (calls.use): 201 { recording: true,
//        recording_id, chunk_ms, bitrate } | 200 { recording: false, reason: 'off' | 'ask' | 'exists' } | 404 |
//        503 { code: 'storage_unavailable' }.
// GET    plays a finished recording: agent and up with calls.use who can see the call's conversation; one byte range at
//        a time; private, no-store; never a storage URL. Audited when a request starts at byte 0, once per
//        member and call in 5 minutes (one play sends several).
// DELETE admin with calls.settings: the audio, then the row; audited. Cannot be undone.
import { z } from 'zod';

import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { auditPlayback, deleteRecording, openRecording, startRecording } from '@/lib/calls/recordings';
import { parseByteRange } from '@/lib/media/byte-range';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { callRecordingKey } from '@/lib/storage/policy';
import { getPrivateObjectRange } from '@/lib/storage/server';
import { callGuard, callId, headers, json, memberOf, notFound, type Params } from '../../_lib/guard';
import { recordingFailure } from '../../_lib/recording';

export const runtime = 'nodejs';

const startSchema = z.object({ mime_type: z.enum(['audio/webm', 'audio/mp4']), manual: z.boolean().optional() }).strict();

export async function POST(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const parsed = startSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const result = await startRecording(memberOf(ctx), id, { mimeType: parsed.data.mime_type, manual: parsed.data.manual === true });
    return json(result, result.recording ? 201 : 200);
  } catch (error) {
    return recordingFailure(error);
  }
}

export async function GET(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const tenant = tenantOf(ctx);
    await requirePermission(tenant, 'calls.use');
    const limit = await checkRateLimit(`calls:recording-play:${ctx.userId}`, RECORDING_PLAY_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    const recording = await openRecording(tenant, id);
    const range = parseByteRange(request.headers.get('range'), recording.byte_size);
    if (range === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${recording.byte_size}` } });
    }
    const object = await getPrivateObjectRange(callRecordingKey(ctx.accountId, recording.id), range ?? undefined);
    // Before the first byte leaves: a play that cannot be recorded is not served.
    if (!range || range.start === 0) await auditPlayback({ ...tenant, userId: ctx.userId }, id);
    return new Response(object.body, {
      status: range ? 206 : 200,
      headers: {
        ...headers,
        'Content-Type': recording.mime_type,
        'Content-Length': String(object.length ?? (range ? range.end - range.start + 1 : recording.byte_size)),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff',
        ...(range ? { 'Content-Range': object.contentRange ?? `bytes ${range.start}-${range.end}/${recording.byte_size}` } : {}),
      },
    });
  } catch (error) {
    return recordingFailure(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    const tenant = tenantOf(ctx);
    await requirePermission(tenant, 'calls.settings');
    const limit = await checkRateLimit(`admin:callRecordingDelete:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    await deleteRecording({ ...tenant, userId: ctx.userId }, id);
    return json({ deleted: true });
  } catch (error) {
    return recordingFailure(error);
  }
}
