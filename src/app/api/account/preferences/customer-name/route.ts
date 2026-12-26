// GET /api/account/preferences/customer-name (A03, 235) — the name customers see above the signed-in member's WhatsApp texts.
//   200 { customer_name, fallback_name, shown, sent_name, text_limit }
//     customer_name  the name the member chose, or null
//     fallback_name  what counts without one: the first word of the profile name, cleaned; null when nothing is left
//     shown          the workspace setting show_agent_name (admins, PUT /api/inbox/settings)
//     sent_name      the name the next WhatsApp text starts with; null while shown is false or there is no name
//     text_limit     how many characters that text may have (4096 without a name)
// PUT /api/account/preferences/customer-name — { customer_name }: 1 to 40 characters, or null or '' for the fallback. 200 the
//   same answer; 400 invalid_customer_name (letters, spaces, dots, hyphens and apostrophes only; nothing like a link).
// 404 not_found while INBOX_TEAM_TOOLS_ENABLED is off. Any member (viewer and up) reads and saves only their own: the member
// comes from the session, and RLS limits writes to their own row. CSRF/mutation origin is enforced by src/proxy.ts.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { customerNameTextLimit, parseCustomerName } from '@/lib/inbox/customer-name';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getCustomerName, saveCustomerName, type CustomerName } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'not_found' }, { status: 404, headers: PRIVATE });

const answer = (name: CustomerName) =>
  NextResponse.json({ ...name, text_limit: customerNameTextLimit(name.sent_name) }, { headers: PRIVATE });

export async function GET() {
  if (!teamToolsEnabled()) return notFound();
  try {
    return answer(await getCustomerName(tenantOf(await getCurrentAccount())));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!teamToolsEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`preferences:customer-name:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { customer_name?: unknown } | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    const cleared = body?.customer_name === null || body?.customer_name === '';
    const name = cleared ? null : parseCustomerName(body?.customer_name);
    if (keys.length !== 1 || keys[0] !== 'customer_name' || (!cleared && !name))
      return NextResponse.json({ error: 'invalid_customer_name', code: 'invalid_customer_name' }, { status: 400, headers: PRIVATE });
    return answer(await saveCustomerName(tenantOf(ctx), name));
  } catch (error) {
    return toErrorResponse(error);
  }
}
