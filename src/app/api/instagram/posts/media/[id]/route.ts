// v3.3-d: shows one file of an Instagram post to a member of its workspace: the bytes, never a storage link. One byte range at a time
// (a browser needs it to play a video). 404: unknown, another workspace's, or deleted with its finished post.
import { requireSession } from '@/lib/auth/session';
import { instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { getPostFile } from '@/lib/instagram/posts';
import { parseByteRange } from '@/lib/media/byte-range';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { instagramPostStorageKey } from '@/lib/storage/policy';
import { getPrivateObjectRange, isMissingObject } from '@/lib/storage/server';
import { actorOf, isUuid, NO_STORE, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
/** A page of 25 carousels is 250 pictures. */
const SHOW_LIMIT = { limit: 1000, windowMs: 60_000 };

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!instagramConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const limited = await checkRateLimit(`instagram:post-file:${session.userId}`, SHOW_LIMIT);
    if (!limited.success) return rateLimitResponse(limited);
    const file = await getPostFile(actorOf(session), id);
    const range = parseByteRange(request.headers.get('range'), file.byteSize);
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...NO_STORE, 'Content-Range': `bytes */${file.byteSize}` } });
    const object = await getPrivateObjectRange(instagramPostStorageKey(session.accountId, id), range ?? undefined).catch((error: unknown) => {
      if (isMissingObject(error)) return null;
      throw error;
    });
    if (!object) return instagramErrorResponse('not_found');
    return new Response(object.body, {
      status: range ? 206 : 200,
      headers: {
        ...NO_STORE,
        'Content-Type': file.contentType,
        'Content-Length': String(object.length ?? (range ? range.end - range.start + 1 : file.byteSize)),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff',
        ...(range ? { 'Content-Range': object.contentRange ?? `bytes ${range.start}-${range.end}/${file.byteSize}` } : {}),
      },
    });
  } catch (error) {
    return routeError(error);
  }
}
