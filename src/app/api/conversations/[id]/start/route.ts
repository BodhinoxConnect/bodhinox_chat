// GET / POST /api/conversations/{id}/start: a member starts a flow, rule or sequence for the customer of this chat (A05, 140).
//   GET 200 MemberStartList (src/lib/flows/member-start.ts): what can start here, with a reason code for each one that cannot now.
//   POST { kind: 'flow' | 'rule' | 'sequence', id, request_id }: 202 { queued: true, request_id } once the job is stored.
//     request_id is a UUID the browser makes for one press of the button; sent again, it answers 202 and starts nothing new.
//   400 invalid_request; 403 viewer, a failed Origin/CSRF check, or a sequence that would write in a chat on a channel the member may not use; 404 not_found (a chat of another workspace or hidden from
//   the member; or INBOX_START_AUTOMATION_ENABLED is off), target_not_found; 409 a refusal code, with kind and id; 429.
// Agents and above, 30 a minute for each member. The session is read with the request, so a custom role counts with its
// level for chats (route-areas.ts), and needs Use in automation too: this names and starts what is made there.
import { NextResponse } from 'next/server';

import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { inboxStartAutomationEnabled } from '@/lib/flows/extra-steps-flag';
import { listMemberStarts, MemberStartError, parseMemberStart, requestMemberStart } from '@/lib/flows/member-start';
import { checkRateLimit, RATE_LIMITS, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY = 1024;
const refuse = (code: string, status: number, ids: object = {}) => NextResponse.json({ error: code, code, ...ids }, { status, headers: NO_STORE });

async function readBody(request: Request) {
  try {
    return parseMemberStart(JSON.parse(new TextDecoder().decode(await readBoundedBody(request, MAX_BODY))));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof BodyTooLargeError) throw new MemberStartError('invalid_request');
    throw error;
  }
}

export async function GET(request: Request, context: Context) {
  if (!inboxStartAutomationEnabled()) return refuse('not_found', 404);
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError();
    requireAreaRole(session, 'automation', 'agent');
    const limit = await checkRateLimit(`memberStartList:${session.userId}`, RATE_LIMITS.memberStart);
    if (!limit.success) return rateLimitResponse(limit);
    const { accountId, userId, role } = session;
    return NextResponse.json(await listMemberStarts({ accountId, userId, role }, (await context.params).id), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof MemberStartError) return refuse(error.code, error.status);
    return toErrorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  if (!inboxStartAutomationEnabled()) return refuse('not_found', 404);
  let asked: { kind: string; id: string } | undefined;
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError();
    requireAreaRole(session, 'automation', 'agent');
    const limit = await checkRateLimit(`memberStart:${session.userId}`, RATE_LIMITS.memberStart);
    if (!limit.success) return rateLimitResponse(limit);
    const { accountId, userId, role } = session;
    const start = await readBody(request);
    asked = { kind: start.kind, id: start.id };
    await requestMemberStart({ accountId, userId, role }, (await context.params).id, start);
    return NextResponse.json({ queued: true, request_id: start.requestId }, { status: 202, headers: NO_STORE });
  } catch (error) {
    if (error instanceof MemberStartError) return refuse(error.code, error.status, asked);
    return toErrorResponse(error);
  }
}
