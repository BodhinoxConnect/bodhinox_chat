// Backlog 315. Only turning it on needs TEAM_REPORTS_ENABLED: the database goes on recording without it, so the note, turning off,
// deleting and a member's own times must work whatever it says.
// GET    /api/presence/recording[?own=1] — whether this workspace records when its members are online, away or busy.
//          200 { recording: { enabled, since, changedAt } | null, available, canManage, hasLines[, own] }. Any member: it is the note on
//          their profile. available: it can be turned on. hasLines (lines that could be deleted) is only ever true for those who may
//          manage it. own: everything kept about the reader, whatever their plan or role (OwnAvailability); null when nothing is recorded.
// PUT    /api/presence/recording — { enabled: boolean }, owners and admins. 200 as GET; 400; 402 plan_limit (turning on needs the plan
//          of Analytics > Team); 403; 404 turning on while TEAM_REPORTS_ENABLED is off; 429;
//          503 busy (presence reports under way for over 3 seconds; nothing is changed, try again).
// DELETE /api/presence/recording — deletes all recorded lines, owners and admins, only while recording is off.
//          200 { deleted }; 403; 409 recording_on; 429.
// This is workspace administration (area 'own'): a custom role never manages it. Session, mutation origin and CSRF checks; audited.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ownAvailability } from '@/lib/analytics/availability';
import { teamReportsEnabled } from '@/lib/analytics/team-reports-config';
import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { errorCode } from '@/lib/broadcasts/failed-tags';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { deletePresenceLines, hasPresenceLines, readPresenceRecording, RecordingOnError, setPresenceRecording } from '@/lib/presence-recording';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.presence');
const PRIVATE = { 'Cache-Control': 'private, no-store' };
const Body = z.object({ enabled: z.boolean() }).strict();

async function state(ctx: TenantContext, own = false) {
  const canManage = !!ctx.role && hasMinRole(ctx.role, 'admin');
  return withTenant(ctx, async (tx) => NextResponse.json({
    recording: await readPresenceRecording(tx, ctx.accountId), available: teamReportsEnabled(), canManage,
    hasLines: canManage && await hasPresenceLines(tx, ctx.accountId), ...(own && { own: await ownAvailability(tx, ctx) }),
  }, { headers: PRIVATE }));
}

/** The admin behind a change, or the 429. */
async function manager(request: Request): Promise<TenantContext | NextResponse> {
  const ctx = await requireRole('admin');
  await assertMutation(request, await requireSession(request));
  const limit = await checkRateLimit(`presence:recording:${ctx.userId}`, RATE_LIMITS.adminAction);
  return limit.success ? tenantOf(ctx) : rateLimitResponse(limit);
}

export async function GET(request: Request) {
  try {
    return await state(tenantOf(await getCurrentAccount()), new URL(request.url).searchParams.get('own') === '1');
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await manager(request);
    if (ctx instanceof NextResponse) return ctx;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: t('invalid_recording'), code: 'invalid_recording' }, { status: 400, headers: PRIVATE });
    if (body.data.enabled && !teamReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE });
    await setPresenceRecording(ctx, body.data.enabled);
    return await state(ctx);
  } catch (error) {
    if (errorCode(error) === '55P03')
      return NextResponse.json({ error: getT('Settings.presenceRecording')('failed'), code: 'busy' }, { status: 503, headers: { ...PRIVATE, 'Retry-After': '5' } });
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const ctx = await manager(request);
    if (ctx instanceof NextResponse) return ctx;
    return NextResponse.json({ deleted: await deletePresenceLines(ctx) }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof RecordingOnError)
      return NextResponse.json({ error: t('recording_on'), code: 'recording_on' }, { status: 409, headers: PRIVATE });
    return toErrorResponse(error);
  }
}
