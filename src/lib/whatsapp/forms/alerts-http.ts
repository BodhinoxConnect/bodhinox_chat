// GET and PUT .../alerts of a WhatsApp form and of a web form (backlog 186): { alerts: { on, ratingField, ratingMax, fields } }.
// Members read, admins write. 404 while FORM_ALERTS_ENABLED is off (before the session is read) and for another workspace's form.
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { isUuid } from '@/lib/inbox/labels';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getFormAlerts, saveFormAlerts, type AlertFormKind } from './alerts';
import { formAlertsEnabled } from './alerts-flag';

type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };
const refused = (code: 'not_found' | 'invalid', status: number) => NextResponse.json({ code }, { status, headers });

export function formAlertRoutes(kind: AlertFormKind, open: () => boolean = () => true) {
  const closed = (id: string) => !formAlertsEnabled() || !open() || !isUuid(id);
  return {
    async GET(_request: Request, { params }: Context) {
      const { id } = await params;
      if (closed(id)) return refused('not_found', 404);
      try {
        const alerts = await getFormAlerts(tenantOf(await requireRole('viewer')), kind, id);
        return alerts ? NextResponse.json({ alerts }, { headers }) : refused('not_found', 404);
      } catch (error) {
        return toErrorResponse(error);
      }
    },
    async PUT(request: Request, { params }: Context) {
      const { id } = await params;
      if (closed(id)) return refused('not_found', 404);
      try {
        const ctx = await requireRole('admin');
        const limit = await checkRateLimit(`forms:alerts:${ctx.userId}`, RATE_LIMITS.adminAction);
        if (!limit.success) return rateLimitResponse(limit);
        const alerts = await saveFormAlerts(tenantOf(ctx), kind, id, await request.json().catch(() => null));
        if (alerts === 'invalid') return refused('invalid', 400);
        return alerts ? NextResponse.json({ alerts }, { headers }) : refused('not_found', 404);
      } catch (error) {
        return toErrorResponse(error);
      }
    },
  };
}
