// GET /api/meta-ads/pages — admin, ad management on. The Facebook Pages the
// connected login manages, to run a new ad from another Page: { pages: [{ id,
// name, connected, first? }] } (never Page tokens; first: the one the login was connected with, while several logins are on). ?adAccountId=<id>: the login that holds this ad account.
// Click-to-Instagram and lead form ads stay on a connected Page.
// GET ?available=1 (&connectionId=<uuid>, needed with several logins) — admin: { pages: [{ id, name }] }, the ones the login
// manages that the workspace does not use yet.
// POST (admin, CSRF) { action: 'add' | 'remove', pageId, connectionId? (add: which login) }: leads of another Page of the
// login come in too, or not any more (502 revoke_failed keeps it). { action: 'country', pageId, countryCode: '91' | null }:
// the country of its leads' phone numbers written without one. 200 { pages } as in the status route.
// 503 meta_ads_not_enabled / manage_not_enabled, 400 invalid_request / invalid_choice,
// 403, 404 not_connected, 409 token_invalid / page_in_use / limit_reached, 429, 502.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { metaAdsConfig, metaAdsManageEnabled } from '@/lib/meta-ads/config';
import { listAdPages } from '@/lib/meta-ads/create';
import { parseAdAccountFilter } from '@/lib/meta-ads/accounts';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE, requireMetaAdsPlan } from '@/lib/meta-ads/http';
import { addPage, listAvailablePages, removePage, setPageCountry } from '@/lib/meta-ads/pages';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const LIMIT = { limit: 30, windowMs: 60_000 };
const pageId = z.string().regex(/^\d{1,32}$/);
const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), pageId, connectionId: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal('remove'), pageId }).strict(),
  z.object({ action: z.literal('country'), pageId, countryCode: z.string().regex(/^[1-9]\d{0,2}$/).nullable() }).strict(),
]);

export async function GET(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const params = new URL(request.url).searchParams;
    const available = params.get('available') === '1';
    if (!available && !metaAdsManageEnabled()) return metaAdsErrorResponse('manage_not_enabled');
    const session = await requireSession(request);
    const limit = await checkRateLimit(`metaAdsPages:${session.userId}`, LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    if (available) {
      const connectionId = params.get('connectionId');
      if (connectionId !== null && !z.string().uuid().safeParse(connectionId).success) return metaAdsErrorResponse('invalid_request');
      return NextResponse.json({ pages: await listAvailablePages(actorOf(session), connectionId) }, { headers: NO_STORE });
    }
    return NextResponse.json({ pages: await listAdPages(actorOf(session), parseAdAccountFilter(params.get('adAccountId'))) }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    await assertMutation(request, session);
    await requireMetaAdsPlan(session);
    const limit = await checkRateLimit(`metaAdsConnection:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return metaAdsErrorResponse('invalid_request');
    const actor = actorOf(session), body = parsed.data;
    const pages = body.action === 'add' ? await addPage(actor, body.pageId, body.connectionId ?? null)
      : body.action === 'remove' ? await removePage(actor, body.pageId) : await setPageCountry(actor, body.pageId, body.countryCode);
    return NextResponse.json({ pages }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
