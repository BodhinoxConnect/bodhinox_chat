// POST /api/conversations/{id}/typing (A02, 209; agent and above, no body): the customer sees "typing" for up to 25 seconds,
//   or until the reply arrives. The browser asks at most every 20 seconds while a reply (never a private note) is written,
//   does not wait for the answer and shows nothing when it fails.
//   204 whether or not it was shown (src/lib/inbox/customer-typing.ts says when it is not). 404 { error: 'not_found' } for a
//   chat this member cannot see, and while INBOX_CUSTOMER_TYPING_ENABLED is off. The proxy enforces session and CSRF.
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { showCustomerTyping } from '@/lib/inbox/customer-typing';
import { isUuid } from '@/lib/inbox/labels';
import { customerTypingEnabled } from '@/lib/inbox/whatsapp-extras';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });

export async function POST(_request: Request, context: Context) {
  if (!customerTypingEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const { id } = await context.params;
    if (!isUuid(id)) return notFound();
    const limit = await checkRateLimit(`customerTypingMember:${ctx.userId}`, { limit: 30, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    if (await showCustomerTyping(tenantOf(ctx), id) === 'not_found') return notFound();
    return new NextResponse(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
