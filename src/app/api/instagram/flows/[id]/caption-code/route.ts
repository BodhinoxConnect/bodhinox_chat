// /api/instagram/flows/{id}/caption-code — any member who can view flows (v2.4-d, caption codes).
//   GET  the flow's caption-code bindings: 200 { bindings: [{ triggerIndex, code, mediaId, permalink, boundAt }] }.
//        While the workspace may post (v3.3-e) also `posts`: [{ code, postId, status, scheduledAt }], the posts made here that it is attached to.
//        Read-only (no CSRF): never a token or a caption.
// 401 signed out; 403 below viewer; 404 not_found or a bad id; 503 while INSTAGRAM_ENABLED is off, or both IG_CAPTION_CODE_ENABLED
// and posting are. Every response is private and uncached.

import { NextResponse } from 'next/server';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { listCaptionCodeBindings, listFlowPosts } from '@/lib/instagram/caption-codes';
import { igCaptionCodeEnabled, igPublishingEnabled, igPublishingSwitchOn, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { actorOf, isUuid, NO_STORE, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const enabled = () => instagramConfig() !== null && (igCaptionCodeEnabled() || igPublishingSwitchOn());

export async function GET(request: Request, context: Context) {
  if (!enabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'viewer')) return instagramErrorResponse('forbidden');
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const actor = actorOf(session);
    const bindings = await listCaptionCodeBindings(actor, id);
    return NextResponse.json({ bindings, ...(igPublishingEnabled(actor.accountId) ? { posts: await listFlowPosts(actor, id) } : {}) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
