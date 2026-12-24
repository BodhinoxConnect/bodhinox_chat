// GET /api/account/failure-summary (any member): how often the workspace gets a summary of failed automations:
//   200 { cadence: off | daily | weekly, can_manage } ('off' when never saved). Read as the member, under RLS.
// PUT (admins and owners): { cadence }. Same answer. Writes one audit row. 400 { error, code: invalid_cadence }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind AUTOMATION_FAILURE_SUMMARY_ENABLED (404 when off,
//   before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  FailureSummaryError,
  failureSummaryEnabled,
  loadFailureSummary,
  parseFailureSummaryInput,
  saveFailureSummary,
} from '@/lib/automations/failure-summary';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });
const answer = (cadence: string, role: string) =>
  NextResponse.json({ cadence, can_manage: role === 'owner' || role === 'admin' }, { headers });

export async function GET() {
  if (!failureSummaryEnabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    return answer(await loadFailureSummary(tenantOf(ctx)), ctx.role);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!failureSummaryEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`failureSummary:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const cadence = parseFailureSummaryInput(await request.json().catch(() => null));
    return answer(await saveFailureSummary(tenantOf(ctx), cadence), ctx.role);
  } catch (error) {
    if (error instanceof FailureSummaryError)
      return NextResponse.json({ error: error.message, code: error.message }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
