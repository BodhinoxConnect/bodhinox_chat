// POST /api/contacts/<id>/crm/<provider>/add (v2.1-h, agent or above, Origin and CSRF proof): queues the look-up of this contact in the CRM,
// which adds it only when it is not there. 202 { queued: true, requested_at }, or 200 { linked: true } when it is linked already.
// 409 no_phone, reconnect_needed, or needs_review while an earlier try has an unclear outcome.
import { queueManualPush } from '@/lib/integrations/crm/record-panel';
import { crmAccepted, crmAgentMutation, crmContactOf, crmErrorResponse, crmJson, crmNotFound } from '@/lib/integrations/crm/routes';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string; provider: string }> }) {
  try {
    const actor = await crmAgentMutation(request);
    const target = await crmContactOf(params);
    if (!target) return crmNotFound();
    const limit = await checkRateLimit(`crmAdd:${actor.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const result = await queueManualPush(actor, target.contactId, target.provider);
    if (!result) return crmNotFound();
    return result.queued ? crmAccepted(result) : crmJson(result);
  } catch (error) {
    return crmErrorResponse(error);
  }
}
