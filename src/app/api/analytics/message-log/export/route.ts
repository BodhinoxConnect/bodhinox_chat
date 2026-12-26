// The message log as a CSV file, built by the worker (v1.3-n, behind MESSAGE_LOG_ENABLED; 404 while off).
//   GET   the workspace's five newest exports: { exports }.
//   POST  { preset?, from?, to?, channel?, number?, source?, status?, phone?, include_text? } asks for one;
//         the run and its job commit before the 202 { report }. Message text only with include_text: true.
// Admins and owners with contacts.export whose numbers are not masked, on a plan with advanced_reports and
// contact_export. 5 requests in 10 minutes each; audited without the number searched for. The file holds
// at most 500,000 rows, lives 7 days and is downloaded through the audited
// /api/analytics/reports/[id]/download.
import { NextResponse } from 'next/server';

import { insightFilters } from '@/lib/analytics/insight-filters';
import { AnalyticsInputError } from '@/lib/analytics/queries';
import { AnalyticsRangeError } from '@/lib/analytics/range';
import { ReportError } from '@/lib/analytics/reports';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { requireAreaRole } from '@/lib/auth/custom-roles';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { getT } from '@/lib/i18n/translate';
import { PHONE_MASKED_MESSAGE, resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { messageLogEnabled } from '@/lib/reports/message-log-config';
import { parseMessageLogQuery } from '@/lib/reports/message-log';
import { listMessageLogExports, requestMessageLogExport } from '@/lib/reports/message-log-request';

const t = getT('Validation.analytics');
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

async function authorize(request: Request, mutation: boolean) {
  const session = await requireSession(request);
  await requirePlanFeature(session, 'advanced_reports');
  if (mutation) await assertMutation(request, session);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError();
  // The worker writes the file as an owner: every chat, and its text. So a custom role needs Manage in chats too.
  requireAreaRole(session, 'chats', 'admin');
  await requirePermission(session, 'contacts.export');
  // Admins are never masked; kept so a lower export role cannot leak numbers.
  if (await resolvePhoneMask(session)) throw new ForbiddenError(PHONE_MASKED_MESSAGE);
  return session;
}

/** The body's filters as the list route's query, so both accept exactly the same values. */
function bodyParams(body: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of ['preset', 'from', 'to', 'channel', 'number', 'source', 'status', 'phone']) {
    const value = body[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || value.length > 64) throw new AnalyticsInputError(`Invalid ${key}`);
    params.set(key, value);
  }
  return params;
}

export async function GET(request: Request) {
  if (!messageLogEnabled()) return notFound();
  try {
    const session = await authorize(request, false);
    const limit = await checkRateLimit(`messageLogExports:${session.userId}`, { limit: 60, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ exports: await listMessageLogExports(session) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!messageLogEnabled()) return notFound();
  try {
    const session = await authorize(request, true);
    const limit = await checkRateLimit(`messageLogExport:${session.userId}`, { limit: 5, windowMs: 10 * 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || (body.include_text !== undefined && typeof body.include_text !== 'boolean'))
      throw new AnalyticsInputError('Invalid body');
    const params = bodyParams(body);
    const { source, status, phone } = parseMessageLogQuery(params);
    const { channel, whatsappConfigId } = insightFilters(params);
    const report = await requestMessageLogExport(session, {
      range: { preset: params.get('preset'), from: params.get('from'), to: params.get('to') },
      channel: channel ?? null, numberId: whatsappConfigId ?? null, source, status, phone, includeText: body.include_text === true,
    });
    return NextResponse.json({ report }, { status: 202 });
  } catch (error) {
    if (error instanceof AnalyticsRangeError) return NextResponse.json({ error: t('invalidRange') }, { status: 400 });
    if (error instanceof AnalyticsInputError) return NextResponse.json({ error: t('invalidFilter') }, { status: 400 });
    if (error instanceof ReportError && error.code === 'too_many_pending')
      return NextResponse.json({ error: t('tooManyReports') }, { status: 429 });
    return toErrorResponse(error);
  }
}
