// GET /c/<code>: a tracked chat link or QR code (v1.3-j). Records the click, then 302 to wa.me with the link's own
// number and text, or to the link's own web address (backlog 299). Never a destination from the request. Unknown, malformed and archived codes, and the switch being
// off, are the same plain 404. Nothing about the code, the page or the visitor is logged.
import { NextResponse } from 'next/server';

import { recordClickAndTarget, resolveChatLink, uncountedTarget } from '@/lib/chat-links/click';
import { chatSourceTrackingEnabled, CLICK_RECORD_PER_LINK, CODE_RE, UNCOUNTED_HEADER } from '@/lib/chat-links/config';
import { classifyDevice, isRealClick, pagePath, referrerPage } from '@/lib/chat-links/ref';
import { linkAccountOf, linkOpensHere } from '@/lib/commerce/link-domain';
import { checkRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
const plain = (text: string, status: number) => new NextResponse(text, { status, headers: HEADERS });
const notFound = () => plain('Link not found', 404);
const open = (target: string | null) => target ? NextResponse.redirect(target, { status: 302, headers: HEADERS }) : notFound();

/** Codes over CLICK_RECORD_PER_LINK, until their window ends: this process asks the shared counter no more. */
const full = new Map<string, number>();

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  if (!chatSourceTrackingEnabled()) return notFound();
  const code = (await params).code.toUpperCase();
  if (!CODE_RE.test(code)) return notFound();
  try {
    // On a workspace's own links address (backlog 87) another workspace's link does not exist.
    const only = await linkAccountOf(request);
    // Over a limit (the address's, marked by the proxy, or the link's) a visitor still gets through, uncounted.
    if (request.headers.get(UNCOUNTED_HEADER) === '1' || (full.get(code) ?? 0) > Date.now()) return open(await uncountedTarget(code, only));
    full.delete(code);
    const link = await resolveChatLink(code);
    if (!link || !linkOpensHere(only, link.accountId)) return notFound();
    const device = classifyDevice(request.headers.get('user-agent'));
    let record = isRealClick(request, device);
    if (record) {
      const limit = await checkRateLimit(`chatLinkClick:${link.linkId}`, CLICK_RECORD_PER_LINK);
      if (!limit.success) full.set(code, limit.reset);
      record = limit.success;
    }
    // Our website button names its page in ?p=, because browsers send other sites only the host.
    const page = referrerPage(request.headers.get('referer'));
    const path = pagePath(new URL(request.url).searchParams.get('p')) ?? page.path;
    return open(await recordClickAndTarget({ ...link, record, host: page.host, path, device }));
  } catch (error) {
    console.error('[chat-link] redirect failed', { category: error instanceof Error ? error.name : 'Error' });
    return plain('Link temporarily unavailable', 503);
  }
}
