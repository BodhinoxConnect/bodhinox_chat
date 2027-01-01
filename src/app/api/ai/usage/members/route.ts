// GET /api/ai/usage/members (admins and owners, 'ai.settings') — each member's AI tokens this India-time month and their limit:
//   200 { default_limit: number | null, members: [{ user_id, name, role, used, limit: number | null }] }. limit null = the default
//   counts; default_limit null = no limit.
// PUT { user_id: member | null (the default for every member), monthly_tokens: positive integer | null (takes it away) }: same answer.
//   400 invalid; 404 when the user is not a member of this workspace. Audited as 'ai.member_limit_updated'.
// A custom role never passes, whatever its level for AI (route-areas.ts: workspace administration). Behind MEMBER_AI_LIMITS_ENABLED
// (404 when off, before the session is read). Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { memberAiLimitsEnabled, parseMemberLimit, readMemberLimits, writeMemberLimit } from '@/lib/ai/member-limits';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: t('common.notFound') }, { status: 404, headers });

export async function GET() {
  if (!memberAiLimitsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    return NextResponse.json(await withTenant(tenantOf(ctx), (tx) => readMemberLimits(tx, ctx.accountId)), { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!memberAiLimitsEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    const limit = await checkRateLimit(`ai-member-limits:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseMemberLimit(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: t('common.invalidRequestBody'), code: 'invalid' }, { status: 400, headers });
    const view = await withTenant(tenantOf(ctx), async (tx) =>
      await writeMemberLimit(tx, { accountId: ctx.accountId, userId: ctx.userId }, input) ? readMemberLimits(tx, ctx.accountId) : null);
    return view ? NextResponse.json(view, { headers }) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}
