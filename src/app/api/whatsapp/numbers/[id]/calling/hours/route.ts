// left-a calling hours and missed-call message of one number. 404 while WHATSAPP_CALL_HOURS_ENABLED is off (before the
// session is read).
// PUT /api/whatsapp/numbers/[id]/calling/hours { mode, week, missed_call: { enabled, text, template_name, template_language } }
//     admins with calls.settings; session, mutation origin and CSRF checks; the callingSettings rate limit. Database only,
//     audited. Answers { calling }; another workspace's number is 404.
import { z } from 'zod';

import { failure, json, memberOf, notFound } from '@/app/api/calls/_lib/guard';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { CALL_HOURS_MODES, CallHoursError, MISSED_CALL_TEXT_MAX } from '@/lib/whatsapp/calling/call-hours';
import { setCallHoursSettings } from '@/lib/whatsapp/calling/call-hours-settings';
import { callHoursEnabled } from '@/lib/whatsapp/calling/flag';
import { NoNumberError } from '@/lib/whatsapp/numbers';

const bodySchema = z.object({
  mode: z.enum(CALL_HOURS_MODES),
  week: z.unknown(),
  missed_call: z.object({
    enabled: z.boolean(), text: z.string().max(MISSED_CALL_TEXT_MAX).nullable(),
    template_name: z.string().max(512).nullable(), template_language: z.string().max(10).nullable(),
  }).strict(),
}).strict();

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!callHoursEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    await requirePermission(tenantOf(ctx), 'calls.settings');
    const limit = await checkRateLimit(`callingSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const { mode, week, missed_call } = parsed.data;
    return json({ calling: await setCallHoursSettings(memberOf(ctx), (await params).id, { mode, week, missed_call }) });
  } catch (error) {
    if (error instanceof CallHoursError) return json({ error: error.code, code: error.code }, error.status);
    if (error instanceof NoNumberError && error.reason !== 'disconnected') return notFound();
    return failure(error);
  }
}
