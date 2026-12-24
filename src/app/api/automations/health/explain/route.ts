// POST /api/automations/health/explain (agents and above, 'ai.insights', rate limited)
//   { run_id, item?: { kind, id } } — one model call that explains up to five stored findings in the member's language.
//   200 { ok: true, explanations } or 200 { ok: false, reason } (AiFallback.<reason>); 400 invalid_request;
//   404 when the run is not this workspace's; 409 in_progress while another request runs; 409 changed when a scan
//   replaced the findings. Only codes and counts reach the model; nothing is sent to a customer or changed.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind AI_AUTOMATION_DOCTOR_ENABLED (404 when off).
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { invalidRequest, NO_STORE } from '@/lib/ai/assist/http';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { explainFindings } from '@/lib/automations/doctor/explain';
import { automationDoctorEnabled } from '@/lib/automations/doctor/flag';
import { parseExplainBody } from '@/lib/automations/doctor/store';
import { deploymentLocale, isAppLocale, LOCALE_COOKIE } from '@/lib/i18n/locales';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const STATUS: Record<string, number> = { not_found: 404, in_progress: 409, changed: 409 };

export async function POST(request: Request) {
  if (!automationDoctorEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'ai.insights');
    // The assistant's own limits, shared with its other actions.
    const user = await checkRateLimit(`ai-assist:${ctx.userId}`, RATE_LIMITS.aiAssistUser);
    if (!user.success) return rateLimitResponse(user);
    const account = await checkRateLimit(`ai-assist-acct:${ctx.accountId}`, RATE_LIMITS.aiAssistAccount);
    if (!account.success) return rateLimitResponse(account);
    const body = parseExplainBody(await request.json().catch(() => null));
    if (!body) return invalidRequest();
    const chosen = (await cookies()).get(LOCALE_COOKIE)?.value;
    const result = await explainFindings({
      accountId: ctx.accountId, userId: ctx.userId, role: ctx.role, ...body, locale: isAppLocale(chosen) ? chosen : deploymentLocale(),
    });
    return NextResponse.json(result, { status: result.ok ? 200 : STATUS[result.reason] ?? 200, headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
