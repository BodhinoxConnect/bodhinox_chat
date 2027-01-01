// GET /r/<token> — public tracked link: record the click, then 302 to the
// stored destination. Campaign tokens are looked up first (unchanged), then
// flow button tokens (Stage 5, src/lib/flows/link-tracking.ts). Only a stored
// destination is ever returned, never a URL from the request. Unknown tokens
// get a plain 404. Nothing about the token, the URL or the visitor is logged.

import { NextResponse } from 'next/server';
import { requestIpKey } from '@/lib/auth/request-ip';
import { clickDetailsEnabled } from '@/lib/broadcasts/click-places';
import { clickDestination, recordClick } from '@/lib/broadcasts/clicks';
import { classifyDevice, isRealClick } from '@/lib/chat-links/ref';
import { linkAccountOf } from '@/lib/commerce/link-domain';
import { flowClickDestination, recordFlowClick } from '@/lib/flows/link-tracking';
import { countryOf } from '@/lib/geo/country';
import { checkRateLimit } from '@/lib/rate-limit';
import { TEST_CLICK_TOKEN } from '@/lib/broadcasts/tracking';

const CLICK_RECORD_LIMIT = { limit: 5, windowMs: 60_000 };

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (token === TEST_CLICK_TOKEN)
    return new NextResponse('This is a test message link. Real recipients are taken to the campaign page and their clicks are counted.', { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' } });
  try {
    // On a workspace's own links address (backlog 87) another workspace's link does not exist.
    const only = await linkAccountOf(request);
    // Repeated hits still redirect, but only a bounded number are recorded.
    const record = (await checkRateLimit(`click:${token}:${requestIpKey(request, 'first')}`, CLICK_RECORD_LIMIT)).success;
    // CLICK_DETAILS_ENABLED: a robot or a link check is no campaign click, and a person's device and country are counted.
    const details = clickDetailsEnabled(), device = classifyDevice(request.headers.get('user-agent'));
    const counts = record && (!details || isRealClick(request, device));
    const place = details && device !== 'bot' ? { device, country: countryOf(request.headers) } : null;
    const destination = (counts ? await recordClick(token, place, only) : await clickDestination(token, only))
      ?? (record ? await recordFlowClick(token, only) : await flowClickDestination(token, only));
    if (!destination) return new NextResponse('Link not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return NextResponse.redirect(destination, { status: 302, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  } catch {
    console.error('[click] redirect failed');
    return new NextResponse('Link temporarily unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
