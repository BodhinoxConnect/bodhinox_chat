// POST /api/whatsapp/templates/[id]/unpause — asks Meta to end the pause of a template (backlog 70 a). Owners and admins with
// the right to submit templates. 404 while TEMPLATE_UNPAUSE_ENABLED is off.
//   200 { result: 'active' | 'paused' | 'refused' | 'changed' | 'unclear', status, meta_message }
// `status` is the stored one, which only Meta's own answer changes. Paused campaigns stay paused.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { templateUnpauseEnabled } from '@/lib/whatsapp/template-help-flag';
import { UnpauseError, unpauseTemplate } from '@/lib/whatsapp/template-unpause';

export const runtime = 'nodejs';

const t = getT('Api.templates');
const headers = { 'Cache-Control': 'private, no-store' };
/** Meta ends a pause by itself or on the first request; more tries do not help. */
const PER_TEMPLATE = { limit: 5, windowMs: 60 * 60_000 };
const ERRORS = {
  notFound: { status: 404, key: 'notFound' },
  notPaused: { status: 409, key: 'unpause.notPaused' },
  deleting: { status: 409, key: 'organise.deleting' },
  notConfigured: { status: 400, key: 'unpause.notConfigured' },
} as const;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!templateUnpauseEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    await requirePermission(tenantOf(ctx), 'templates.submit');
    const id = z.string().uuid().safeParse((await context.params).id);
    if (!id.success) return NextResponse.json({ error: t('invalidId') }, { status: 400, headers });
    const templateId = id.data.toLowerCase();
    const userLimit = await checkRateLimit(`template-unpause:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const limit = await checkRateLimit(`template-unpause:${ctx.accountId}:${templateId}`, PER_TEMPLATE);
    if (!limit.success) return rateLimitResponse(limit);
    const { result, status, metaMessage } = await unpauseTemplate(ctx.db, { ...tenantOf(ctx), userId: ctx.userId }, templateId);
    return NextResponse.json({ result, status, meta_message: metaMessage }, { headers });
  } catch (error) {
    if (error instanceof UnpauseError) {
      const { status, key } = ERRORS[error.code];
      return NextResponse.json({ error: t(key) }, { status, headers });
    }
    return toErrorResponse(error);
  }
}
