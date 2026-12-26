// POST /api/broadcasts/sms { name, templateId, template, audience, variables, optOutInText?, scheduledAt?, sendWindow?, clientRequestId? } — create
// an SMS campaign, now or for later (agent+ with campaigns.send, checked again in the transaction). `template` is the text the member saw: 409
// template_changed when it is another one by now. The campaign, its people and the dispatch job commit together; the worker sends
// (lib/broadcasts/sms). 404 while SMS_CAMPAIGNS_ENABLED is off.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { createSmsBroadcast } from '@/lib/broadcasts/sms';
import { smsCampaignsEnabled } from '@/lib/sms/config';

export const runtime = 'nodejs';
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  if (!smsCampaignsEnabled()) return NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaign creation requires an agent role');
    await assertMutation(request, session);
    const scope = { accountId: session.accountId, userId: session.userId, role: session.role };
    await requirePermission(scope, 'campaigns.send');
    const { id, recipients, duplicate } = await createSmsBroadcast(scope, await readBoundedJson(request));
    // A repeated request id answers 200 with the campaign it already created.
    return NextResponse.json({ id, recipients }, { status: duplicate ? 200 : 202, headers: NO_STORE });
  } catch (error) {
    // The code says which sentence the screen shows.
    if (error instanceof AuthError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
