// POST /api/lists/pasted — "Paste numbers" in the campaign wizard (ie-b): pasted numbers become contacts and one
// list (lib/audience/lists createPastedList). 404 while CAMPAIGN_LIST_TOOLS_ENABLED is off, before the session is read.
import { NextResponse } from 'next/server';
import { audienceError } from '@/lib/audience/http';
import { createPastedList } from '@/lib/audience/lists';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { campaignListToolsEnabled } from '@/lib/broadcasts/list-tools-flag';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const MAX_BODY = 64 * 1024;
const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  if (!campaignListToolsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Pasting numbers requires an agent role');
    await assertMutation(request, session);
    const scope = { accountId: session.accountId, userId: session.userId, role: session.role };
    await requirePermission(scope, 'campaigns.send');
    const limit = await checkRateLimit(`pastedList:${session.userId}`, { limit: 10, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);

    if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw new AuthError('This request is too large', 413);
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_BODY) throw new AuthError('This request is too large', 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new AuthError('Invalid JSON', 400); }

    return NextResponse.json(await createPastedList(scope, body), { status: 201, headers });
  } catch (error) {
    return audienceError(error);
  }
}
