// v3.3-e: the comment automations that wait for a post, for the "Auto DM" choice of a post.
// GET ?instagram_account_id=<uuid>   any member -> { automations: [{ flowId, name, code, live, postId }] }
//     `live`: turned on (one that is off can be attached too). `postId`: the post it is attached to already.
// 503 instagram_not_enabled while Instagram or posting is off for the workspace.
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { igPublishingSwitchOn } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { listWaitingAutomations } from '@/lib/instagram/posts';
import { postRouteError } from '../../_lib/post-error';
import { actorOf, isUuid, NO_STORE } from '../../_lib/route';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!igPublishingSwitchOn()) return notEnabledResponse();
    const session = await requireSession(request);
    const instagramAccountId = new URL(request.url).searchParams.get('instagram_account_id') ?? '';
    if (!isUuid(instagramAccountId)) return instagramErrorResponse('invalid_request');
    return NextResponse.json({ automations: await listWaitingAutomations(actorOf(session), instagramAccountId) }, { headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}
