// POST /api/inbox/link-preview { url } (feature 241, agents and above): what a link in the composer looks like.
// 200 { preview: { site, title, description, image } } or, for every failure alike (bad link, private address, too slow,
// not a web page, ...), 200 { preview: null }. 404 { error: 'not_found' } while INBOX_COMPOSER_TOOLS_ENABLED is off,
// before any other work; 429 above 30 a minute per member or 120 per workspace. The link is never stored or logged.
// Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';

import { NO_STORE } from '@/lib/ai/assist/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { composerToolsEnabled } from '@/lib/inbox/composer-tools';
import { loadLinkPreview } from '@/lib/inbox/link-preview';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!composerToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const ctx = await requireRole('agent');
    const member = await checkRateLimit(`linkPreview:${ctx.accountId}:${ctx.userId}`, { limit: 30, windowMs: 60_000 });
    if (!member.success) return rateLimitResponse(member);
    const workspace = await checkRateLimit(`linkPreviewAccount:${ctx.accountId}`, { limit: 120, windowMs: 60_000 });
    if (!workspace.success) return rateLimitResponse(workspace);
    const body = await request.json().catch(() => null) as { url?: unknown } | null;
    return NextResponse.json({ preview: await loadLinkPreview(body?.url) }, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
