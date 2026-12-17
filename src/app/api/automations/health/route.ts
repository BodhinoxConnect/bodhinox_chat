// GET /api/automations/health (any member): the latest stored automation health result:
//   200 { run: null | { id, scanned_at, findings, truncated, failed_signals, explanations }, can_scan, ai: { ok, reason } }.
//   Read as the member, under RLS; explanations are those of the member's language.
// POST (agents and above, rate limited): "Check again". 202 { queued: true } once the scan job is committed.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind AI_AUTOMATION_DOCTOR_ENABLED (404 when off, before the
//   session is read).
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { NO_STORE } from '@/lib/ai/assist/http';
import { isAiFeatureAvailable } from '@/lib/ai/settings';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { automationDoctorEnabled } from '@/lib/automations/doctor/flag';
import { requestHealthScan } from '@/lib/automations/doctor/scan';
import { readLatestRun } from '@/lib/automations/doctor/store';
import { withTenant } from '@/lib/db/tenant';
import { deploymentLocale, isAppLocale, LOCALE_COOKIE } from '@/lib/i18n/locales';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });

export async function GET() {
  if (!automationDoctorEnabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    const chosen = (await cookies()).get(LOCALE_COOKIE)?.value;
    const locale = isAppLocale(chosen) ? chosen : deploymentLocale();
    const body = await withTenant(tenantOf(ctx), async (tx) => {
      const run = await readLatestRun(tx, ctx.accountId, locale);
      const ai = await isAiFeatureAvailable(tx, ctx, 'insights');
      return { run, can_scan: hasMinRole(ctx.role, 'agent'), ai: { ok: ai.ok, reason: ai.ok ? null : ai.reason } };
    });
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST() {
  if (!automationDoctorEnabled()) return off();
  try {
    const ctx = await requireRole('agent');
    const limit = await checkRateLimit(`automation-health:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await requestHealthScan(ctx.accountId);
    return NextResponse.json({ queued: true }, { status: 202, headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
