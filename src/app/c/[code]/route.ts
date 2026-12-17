// GET /c/<code>: a tracked chat link or QR code (v1.3-j). Records the click, then 302 to wa.me with the link's own
// number and text. Never a destination from the request. Unknown, malformed and archived codes, and the switch being
// off, are the same plain 404. Nothing about the code, the page or the visitor is logged.
import { NextResponse } from 'next/server';

import { recordClickAndTarget, resolveChatLink } from '@/lib/chat-links/click';
import { chatSourceTrackingEnabled, CLICK_RECORD_PER_LINK, CODE_RE } from '@/lib/chat-links/config';
import { classifyDevice, referrerPage } from '@/lib/chat-links/ref';
import { checkRateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
const plain = (text: string, status: number) => new NextResponse(text, { status, headers: HEADERS });
const notFound = () => plain('Link not found', 404);

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  if (!chatSourceTrackingEnabled()) return notFound();
  const code = (await params).code.toUpperCase();
  if (!CODE_RE.test(code)) return notFound();
  try {
    const link = await resolveChatLink(code);
    if (!link) return notFound();
    // Next answers HEAD from this handler; a check is not a click. Over the limit a visitor still gets through, uncounted.
    const record = request.method !== 'HEAD' && (await checkRateLimit(`chatLinkClick:${link.linkId}`, CLICK_RECORD_PER_LINK)).success;
    const target = await recordClickAndTarget({
      ...link, record, ...referrerPage(request.headers.get('referer')), device: classifyDevice(request.headers.get('user-agent')),
    });
    return target ? NextResponse.redirect(target, { status: 302, headers: HEADERS }) : notFound();
  } catch (error) {
    console.error('[chat-link] redirect failed', { category: error instanceof Error ? error.name : 'Error' });
    return plain('Link temporarily unavailable', 503);
  }
}
