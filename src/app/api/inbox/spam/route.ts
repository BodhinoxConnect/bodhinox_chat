// POST /api/inbox/spam (agents and above) — mark one WhatsApp chat as spam, or take it out of Spam (spam-a).
//   Body: { conversation_id, action: 'mark' | 'unmark' }. The chat must be one the member may see: any other id is 404.
//   200 { spam, reason, reopened? } (reopened: a closed chat the customer wrote into is open again); 400 { error, code: 'invalid_request' } (also for an Instagram or website chat); 404, also
//   while WHATSAPP_SPAM_PROTECTION_ENABLED is off (code 'not_available').
//   CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { setConversationSpam } from '@/lib/inbox/spam/actions';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isUuid } from '@/lib/inbox/saved-filters';

const headers = { 'Cache-Control': 'private, no-store' };
const invalid = () => NextResponse.json({ error: 'Invalid request', code: 'invalid_request' }, { status: 400, headers });

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!spamProtectionEnabled()) return NextResponse.json({ error: 'Not found', code: 'not_available' }, { status: 404, headers });
    const limit = await checkRateLimit(`inboxSpam:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { conversation_id?: unknown; action?: unknown } | null;
    const id = body?.conversation_id;
    if (!isUuid(id) || (body?.action !== 'mark' && body?.action !== 'unmark')) return invalid();
    const tenant = tenantOf(ctx);
    const result = await withTenant(tenant, (tx) => setConversationSpam(tx, tenant, id, body.action === 'mark'));
    if (result === 'not_found') return NextResponse.json({ error: 'Conversation not found' }, { status: 404, headers });
    return result === 'not_whatsapp' ? invalid() : NextResponse.json(result, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
