// /api/meta-ads/written — the ads Khaga wrote (backlog 61), admins only. They are written and kept by POST /api/meta-ads/ai.
// GET: { written: [{ id, kind, shape, about, people, linkUrl, productPhoto, byName, createdAt }] }, newest first.
// GET ?id=<uuid>: { written } with its variants. Neither asks the AI.
// DELETE (CSRF) ?id=<uuid>: 200 { ok }; ads made from it stay.
// 404 not_found, also while AD_WRITTEN_ADS_ENABLED is off. 503 meta_ads_not_enabled, 400 invalid_request, 403.

import { NextResponse } from 'next/server';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { adWrittenAdsEnabled, metaAdsConfig } from '@/lib/meta-ads/config';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE } from '@/lib/meta-ads/http';
import { deleteWritten, listWritten, openWritten } from '@/lib/meta-ads/written';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!adWrittenAdsEnabled()) return metaAdsErrorResponse('not_found');
    const actor = actorOf(await requireSession(request));
    const id = new URL(request.url).searchParams.get('id');
    return NextResponse.json({ written: id === null ? await listWritten(actor) : await openWritten(actor, id) }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    if (!adWrittenAdsEnabled()) return metaAdsErrorResponse('not_found');
    const session = await requireSession(request);
    await assertMutation(request, session);
    await deleteWritten(actorOf(session), new URL(request.url).searchParams.get('id') ?? '');
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
