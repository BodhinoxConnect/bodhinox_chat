// Backlog 315. All three answer 404 while TEAM_REPORTS_ENABLED is off (before the session is read).
// GET    /api/presence/recording — whether this workspace records when its members are online, away or busy.
//          200 { recording: { enabled, since, changedAt } | null, canManage, hasLines }. Any member: it is the note on their profile.
//          hasLines (lines that could be deleted) is only ever true for those who may manage it.
// PUT    /api/presence/recording — { enabled: boolean }, owners and admins. 200 as GET; 400; 402 plan_limit (turning on needs the plan
//          of Analytics > Team); 403; 429.
// DELETE /api/presence/recording — deletes all recorded lines, owners and admins, only while recording is off.
//          200 { deleted }; 403; 409 recording_on; 429.
// This is workspace administration (area 'own'): a custom role never manages it. Session, mutation origin and CSRF checks; audited.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { teamReportsEnabled } from '@/lib/analytics/team-reports-config';
import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { deletePresenceLines, hasPresenceLines, readPresenceRecording, RecordingOnError, setPresenceRecording } from '@/lib/presence-recording';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.presence');
const PRIVATE = { 'Cache-Control': 'private, no-store' };
const Body = z.object({ enabled: z.boolean() }).strict();
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE });

async function state(ctx: TenantContext) {
  const canManage = !!ctx.role && hasMinRole(ctx.role, 'admin');
  return withTenant(ctx, async (tx) => NextResponse.json({
    recording: await readPresenceRecording(tx, ctx.accountId), canManage, hasLines: canManage && await hasPresenceLines(tx, ctx.accountId),
  }, { headers: PRIVATE }));
}

/** The admin behind a change, or the 429. */
async function manager(request: Request): Promise<TenantContext | NextResponse> {
  const ctx = await requireRole('admin');
  await assertMutation(request, await requireSession(request));
  const limit = await checkRateLimit(`presence:recording:${ctx.userId}`, RATE_LIMITS.adminAction);
  return limit.success ? tenantOf(ctx) : rateLimitResponse(limit);
}

export async function GET() {
  if (!teamReportsEnabled()) return notFound();
  try {
    return await state(tenantOf(await getCurrentAccount()));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!teamReportsEnabled()) return notFound();
  try {
    const ctx = await manager(request);
    if (ctx instanceof NextResponse) return ctx;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: t('invalid_recording'), code: 'invalid_recording' }, { status: 400, headers: PRIVATE });
    await setPresenceRecording(ctx, body.data.enabled);
    return await state(ctx);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  if (!teamReportsEnabled()) return notFound();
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
