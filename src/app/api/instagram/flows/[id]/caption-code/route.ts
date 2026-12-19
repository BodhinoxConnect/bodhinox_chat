// /api/instagram/flows/{id}/caption-code — any member who can view flows (v2.4-d, caption codes).
//   GET  the flow's caption-code bindings: 200 { bindings: [{ triggerIndex, code, mediaId, permalink, boundAt }] }.
//        Read-only (no CSRF): never a token or a caption.
// 401 signed out; 403 below viewer; 404 not_found or a bad id; 503 while INSTAGRAM_ENABLED or IG_CAPTION_CODE_ENABLED
// is off. Every response is private and uncached.

import { NextResponse } from 'next/server';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { listCaptionCodeBindings } from '@/lib/instagram/caption-codes';
import { igCaptionCodeEnabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { actorOf, isUuid, NO_STORE, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const enabled = () => instagramConfig() !== null && igCaptionCodeEnabled();

export async function GET(request: Request, context: Context) {
  if (!enabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'viewer')) return instagramErrorResponse('forbidden');
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    return NextResponse.json({ bindings: await listCaptionCodeBindings(actorOf(session), id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
