// POST /api/contacts/bulk — add to / remove from a list, add a tag, or delete
// every contact matching the contacts page's view:
// { scope: { segmentId? | listId? | tagIds?, search? }, action: { type, listId? | tagId? }, expected }.
// Agents and above; the proxy enforces Origin and CSRF on every API mutation.
// 409 when the match count is no longer `expected`.
// A07 (152): actions `archive` and `restore`, at most 10 a minute for each member (429); 400 while CONTACT_ARCHIVE_ENABLED is off.
// A07 (172): action { type: 'add_to_sequence', sequenceId, preview?: true }, at most 5,000 contacts; also needs the area Automations.
//   200 { matched, changed: who joined, left_out: { archived, blocked, opted_out, joined_before, no_address, no_access } }; with `preview` the
//   same numbers and nothing is saved (30 a minute, else 10). 404 for another workspace's or an archived sequence; 400 while
//   CONTACT_BULK_SEQUENCE_ENABLED is off.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { BulkCountChangedError, bulkContactAction } from '@/lib/contacts/bulk';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const type = body?.action?.type;
    if (type === 'add_to_sequence') requireAreaRole(ctx, 'automation', 'agent');
    if (['archive', 'restore', 'add_to_sequence'].includes(type)) {
      const kind = type !== 'add_to_sequence' ? 'archive' : body.action.preview === true ? 'sequence-preview' : 'sequence';
      const limit = await checkRateLimit(`contacts:${kind}:bulk:${ctx.userId}`, { limit: kind === 'sequence-preview' ? 30 : 10, windowMs: 60_000 });
      if (!limit.success) return rateLimitResponse(limit);
    }
    return NextResponse.json(await bulkContactAction(tenantOf(ctx), body));
  } catch (err) {
    if (err instanceof BulkCountChangedError)
      return NextResponse.json({ error: err.message, matched: err.matched }, { status: 409 });
    return audienceError(err);
  }
}
