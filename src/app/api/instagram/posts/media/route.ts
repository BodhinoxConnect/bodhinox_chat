// v3.3-d: the files of Instagram posts. 503 instagram_not_enabled while IG_PUBLISHING_ENABLED is off or IG_PUBLISHING_ACCOUNTS leaves the workspace out.
// POST /api/instagram/posts/media  (admin, Origin + CSRF) 201 { media }: one file for a post that is still to be made.
//     The file itself as the body (JPEG, PNG or WebP up to 16 MB; MP4 or MOV up to 100 MB), Content-Length required; or, as
//     application/json, { library_media_id }: a copy of a file of the workspace's library.
//     Refused: { error: <code> } from post-media.ts, or limit_reached (402) when the plan's storage is full.
// src/proxy.ts does not run for this address: it would hold the whole video in memory and cut it at 32 MB. Everything it checks
// (session, Origin, CSRF) is checked here, before the body is read.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readBoundedBody } from '@/lib/api/bounded-body';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { igPublishingEnabled, igPublishingSwitchOn } from '@/lib/instagram/config';
import { InstagramError } from '@/lib/instagram/errors';
import { notEnabledResponse } from '@/lib/instagram/http';
import { copyLibraryFileToPost, PostMediaError, storePostMedia } from '@/lib/instagram/post-media';
import { actorOf, adminMutation, NO_STORE, routeError } from '../../_lib/route';

export const runtime = 'nodejs';

const Copy = z.object({ library_media_id: z.uuid() }).strict();

/** The JSON body, read up to 1 KB: nothing in front of this route limits it. Null when larger or unreadable. */
const smallJson = async (request: Request): Promise<unknown> =>
  readBoundedBody(request, 1024, 10_000).then((bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'))).catch(() => null);

export async function POST(request: Request) {
  if (!igPublishingSwitchOn()) return notEnabledResponse();
  try {
    const session = await adminMutation(request, 'post-media');
    if (session instanceof NextResponse) return session;
    if (!igPublishingEnabled(session.accountId)) return notEnabledResponse();
    const contentType = request.headers.get('content-type') ?? '';
    const length = request.headers.get('content-length') ?? '';
    let media;
    if (contentType.split(';')[0].trim().toLowerCase() === 'application/json') {
      const body = Copy.safeParse(await smallJson(request));
      if (!body.success) throw new InstagramError('invalid_request');
      media = await copyLibraryFileToPost(actorOf(session), body.data.library_media_id);
    } else {
      if (!/^\d{1,15}$/.test(length) || !request.body) throw new PostMediaError('size_mismatch');
      media = await storePostMedia(actorOf(session), { contentType, declaredBytes: Number(length), body: request.body });
    }
    return NextResponse.json({ media }, { status: 201, headers: NO_STORE });
  } catch (error) {
    // A browser reads the answer only once its whole body is taken: refused half way (not a video, the storage is down) it would
    // see a lost connection instead of the reason. The rest is dropped; Content-Length and the server's time limit bound it.
    if (request.bodyUsed && request.body && !request.body.locked) void request.body.pipeTo(new WritableStream()).catch(() => undefined);
    if (error instanceof PostMediaError) return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    return routeError(error instanceof PlanLimitError ? new InstagramError('limit_reached') : error);
  }
}
