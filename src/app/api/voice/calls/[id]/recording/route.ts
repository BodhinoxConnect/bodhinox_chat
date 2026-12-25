// ca1-e: the audio of one AI call. 404 while VOICE_AGENT_ENABLED is off (before the session is read).
// GET plays a ready recording: agent and up with voice.review who may see the call; one byte range at a time; private,
//     no-store; never a storage address. Every range is audited before its first byte (voice.recording.played), whichever
//     byte it starts at, but only once per member and call in 5 minutes: one play sends several requests.
//     404 not_found | 416 | 503 storage_unavailable (nothing audited).
import { parseByteRange } from '@/app/api/calls/_lib/recording';
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { voiceRecordingKey } from '@/lib/storage/policy';
import { getPrivateObjectRange, isMissingObject } from '@/lib/storage/server';
import { auditVoiceReview, openVoiceRecording } from '@/lib/voice/review';
import { headers, json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit: { name: 'recording', rule: RECORDING_PLAY_LIMIT } }, async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const recording = await openVoiceRecording(member, id);
    const range = parseByteRange(request.headers.get('range'), recording.byte_size);
    if (range === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${recording.byte_size}` } });
    }
    let object: Awaited<ReturnType<typeof getPrivateObjectRange>>;
    try {
      object = await getPrivateObjectRange(voiceRecordingKey(member.accountId, recording.id), range ?? undefined);
    } catch (error) {
      if (isMissingObject(error)) return notFound();
      console.error('[voice] recording not read from storage', error instanceof Error ? error.name : 'unknown');
      return json({ error: 'storage_unavailable', code: 'storage_unavailable' }, 503);
    }
    try {
      await auditVoiceReview(member, id, 'voice.recording.played');
    } catch (error) {
      // A play that cannot be recorded is not served: the open object is dropped, not left hanging.
      await object.body.cancel().catch(() => undefined);
      throw error;
    }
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
  });
}
