// v2.0-c permission settings of one number. 404 while WHATSAPP_CALLING_OUTBOUND_ENABLED is off (before the session is read).
// PUT /api/whatsapp/numbers/[id]/calling/permissions { auto_request, template_name, template_language }
//     admins with calls.settings: ask for permission to call after a missed call, and the approved template used when the
//     24-hour window is closed (both template fields or neither). Database only, audited. Answers { calling }.
import { z } from 'zod';

import { failure, json, memberOf, notFound } from '@/app/api/calls/_lib/guard';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { setPermissionSettings } from '@/lib/whatsapp/calling/permissions';
import { NoNumberError } from '@/lib/whatsapp/numbers';

const bodySchema = z.object({
  auto_request: z.boolean(), template_name: z.string().max(512).nullable(), template_language: z.string().max(10).nullable(),
}).strict();

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    await requirePermission(tenantOf(ctx), 'calls.settings');
    const limit = await checkRateLimit(`callingSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const calling = await setPermissionSettings(memberOf(ctx), (await params).id, {
      autoRequest: parsed.data.auto_request, templateName: parsed.data.template_name, templateLanguage: parsed.data.template_language,
    });
    return json({ calling });
  } catch (error) {
    if (error instanceof NoNumberError && error.reason !== 'disconnected') return notFound();
    return failure(error);
  }
}
