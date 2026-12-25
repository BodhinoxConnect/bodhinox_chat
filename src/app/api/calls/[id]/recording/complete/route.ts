// v2.0-e the browser has sent the whole recording. 404 while WHATSAPP_CALL_RECORDING_ENABLED is off.
// POST /api/calls/[id]/recording/complete { partial? }  the member who started it: the job that joins the chunks is queued
//      before this answers 200 { status: 'processing' | 'ready' | 'empty' } ('empty': nothing was uploaded, the row is gone).
import { z } from 'zod';

import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { completeRecording } from '@/lib/calls/recordings';
import { callGuard, callId, json, memberOf, notFound, type Params } from '../../../_lib/guard';
import { recordingFailure } from '../../../_lib/recording';

export const runtime = 'nodejs';

const bodySchema = z.object({ partial: z.boolean().optional() }).strict();

export async function POST(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await completeRecording(memberOf(ctx), id, { partial: parsed.data.partial === true }));
  } catch (error) {
    return recordingFailure(error);
  }
}
