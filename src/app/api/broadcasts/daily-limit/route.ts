// /api/broadcasts/daily-limit (backlog 79): each number's own limit of campaign messages per day.
//   GET agents and above; 404 while CAMPAIGN_DAILY_LIMIT_ENABLED is off and no number has a limit. A limit that is already set
//       stays visible with the switch off, because it stays in force.
//   PUT { whatsappConfigId, perDay: number | null } admins and owners; with the switch off only for a number that has a limit.
// Counts only. The mutation origin and CSRF header are checked by src/proxy.ts, as for every /api write.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { readDailyLimits, saveDailyLimit } from '@/lib/broadcasts/daily-limit';
import { campaignDailyLimitEnabled, DAILY_LIMIT_RANGE } from '@/lib/broadcasts/daily-limit-flag';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });
const answer = (numbers: Awaited<ReturnType<typeof readDailyLimits>>) =>
  NextResponse.json({ numbers: numbers ?? [], range: DAILY_LIMIT_RANGE }, { headers });

const bodySchema = z.object({
  whatsappConfigId: z.string().uuid(),
  perDay: z.number().int().min(DAILY_LIMIT_RANGE.min).max(DAILY_LIMIT_RANGE.max).nullable(),
}).strict();

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    const numbers = await withTenant(tenantOf(ctx), (tx) => readDailyLimits(tx, tenantOf(ctx)));
    return numbers ? answer(numbers) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`dailyLimit:${ctx.userId}`, { limit: 20, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await readBoundedJson(request, 1024));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid daily limit' }, { status: 400, headers });
    const { whatsappConfigId, perDay } = parsed.data;
    return await withTenant(tenantOf(ctx), async (tx) => {
      if (!campaignDailyLimitEnabled() && !(await readDailyLimits(tx, tenantOf(ctx)))?.some((n) => n.id === whatsappConfigId)) return notFound();
      await saveDailyLimit(tx, tenantOf(ctx), whatsappConfigId, perDay);
      return answer(await readDailyLimits(tx, tenantOf(ctx)));
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
