// GET /s/<handle>/links/go/<key>: a click on the link page (v2.4-e2, LINK_PAGE_V2_ENABLED). Counts the click for the day,
// then 302 to what the owner saved under that key (src/lib/commerce/link-page-analytics.ts). Never a destination from the
// request. The switch off, a malformed or unknown key, and a hidden shop or page are the same plain 404. A HEAD, a
// prefetch, a robot or a click over the workspace's limit still goes through, uncounted. Nothing about the key, the shop
// or the visitor is logged. Under /s/, so the proxy's per-address limit and the shop's own address apply.
import { NextResponse } from 'next/server';

import { classifyDevice } from '@/lib/chat-links/ref';
import { resolveLinkPageClick } from '@/lib/commerce/link-page-analytics';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { LINK_PAGE_CLICK_LIMIT, parseTargetKey } from '@/lib/commerce/link-page-keys';
import { isShopHandleFormat } from '@/lib/commerce/public-shop';
import { shortShopPath } from '@/lib/commerce/shop-domain-config';
import { foreignPageHost } from '@/lib/commerce/shop-page-host';
import { checkRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
const plain = (text: string, status: number) => new NextResponse(text, { status, headers: HEADERS });
const notFound = () => plain('Link not found', 404);

/** A HEAD check, a browser's or the router's prefetch, or a robot is not a click. */
const isClick = (request: Request) => request.method !== 'HEAD' && classifyDevice(request.headers.get('user-agent')) !== 'bot'
  && !/prefetch/i.test(`${request.headers.get('sec-purpose')} ${request.headers.get('purpose')}`)
  && request.headers.get('next-router-prefetch') === null;

export async function GET(request: Request, { params }: { params: Promise<{ handle: string; key: string }> }) {
  if (!linkPageV2Enabled()) return notFound();
  const { handle, key } = await params;
  if (!isShopHandleFormat(handle) || !parseTargetKey(key)) return notFound();
  try {
    // Counted per workspace, and only once the key resolved: an unknown shop or key writes no rate-limit row.
    const record = isClick(request)
      && (async (accountId: string) => (await checkRateLimit(`linkPageClick:${accountId}`, LINK_PAGE_CLICK_LIMIT)).success);
    const found = await resolveLinkPageClick(handle, key, record);
    if (!found) return notFound();
    // A shop page keeps the visitor's address: relative, and short on the shop's own address.
    const location = found.internal && (await foreignPageHost()) !== null ? shortShopPath(found.target, handle) : found.target;
    return new NextResponse(null, { status: 302, headers: { ...HEADERS, Location: location } });
  } catch (error) {
    console.error('[link-page] redirect failed', { category: error instanceof Error ? error.name : 'Error' });
    return plain('Link temporarily unavailable', 503);
  }
}
