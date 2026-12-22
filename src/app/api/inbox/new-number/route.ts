// New message to a number that is not a saved contact (ie-c, INBOX_NEW_NUMBER_ENABLED, off by default).
//
// GET /api/inbox/new-number (viewer+) -> 200 { available }: whether this member may use it (switch on, agent or above, numbers not masked,
//   and /api/whatsapp/send would let them send: not the demo, manual replies not blocked, a connected number they may use).
// POST /api/inbox/new-number { phone } (agent+; CSRF/Origin by src/proxy.ts) -> 200 { contact_id, created, phone }: finds or saves the contact;
//   `phone` is its stored number (digits), which can differ from the typed one by a trunk zero.
//   The dialog calls it only when the member sends the first template; the template then goes through /api/whatsapp/send, which allows
//   nothing but a template while the customer has not written. The number travels in the body only, never in a URL or a log.
//   404 { code: not_available } while the switch is off; 403 phone_masked for a member whose numbers are masked, whatever they typed;
//   400 invalid_phone; 409 contact_blocked; 402 plan_limit. 20 per 10 minutes per member.
import { NextResponse } from 'next/server';

import { ContactError } from '@/lib/api/v1/contacts';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { getT } from '@/lib/i18n/translate';
import { contactForNewNumber, inboxNewNumberEnabled, NewNumberError, newNumberAvailable } from '@/lib/inbox/open-by-phone';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Api.newNumber');
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const available = await newNumberAvailable({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role });
    return NextResponse.json({ available }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!inboxNewNumberEnabled()) return NextResponse.json({ error: t('not_available'), code: 'not_available' }, { status: 404, headers });
    const limit = await checkRateLimit(`inboxNewNumber:${ctx.userId}`, RATE_LIMITS.inboxNewNumber);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await request.json().catch(() => null);
    const phone = body && typeof body === 'object' ? (body as { phone?: unknown }).phone : undefined;
    const { contactId, created, phone: stored } = await contactForNewNumber(ctx.db, { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, phone);
    return NextResponse.json({ contact_id: contactId, created, phone: stored }, { headers });
  } catch (error) {
    if (error instanceof NewNumberError) return NextResponse.json({ error: t(error.code), code: error.code }, { status: error.status, headers });
    if (error instanceof PlanLimitError) return NextResponse.json({ error: error.message, code: 'plan_limit' }, { status: 402, headers });
    if (error instanceof ContactError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    return toErrorResponse(error);
  }
}
