// POST /api/contacts/<id>/crm/<provider>/refresh { auto? } (v2.1-h, agent or above, Origin and CSRF proof): queues one read of the linked
// record. 202 { queued: true, requested_at }, or 200 { queued: false } when the copy is fresh. 409 not_linked or reconnect_needed.
import { queueRecordRefresh } from '@/lib/integrations/crm/record-panel';
import { crmAccepted, crmAgentMutation, crmContactOf, crmErrorResponse, crmJson, crmNotFound } from '@/lib/integrations/crm/routes';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string; provider: string }> }) {
  try {
    const actor = await crmAgentMutation(request);
    const target = await crmContactOf(params);
    if (!target) return crmNotFound();
    const body = (await request.json().catch(() => null)) as { auto?: unknown } | null;
    const auto = body?.auto === true;
    // The automatic refresh on opening a chat counts only against its member, so one fast member cannot use up the workspace's
    // budget and turn everyone else's Refresh into 429. It queues only for a stale copy, and the job is deduped.
    const buckets = [[`crmRefresh:${actor.userId}`, RATE_LIMITS.crmRefreshUser], [`crmRefresh:${actor.accountId}`, RATE_LIMITS.crmRefreshAccount]] as const;
    for (const [key, rule] of auto ? buckets.slice(0, 1) : buckets) {
      const limit = await checkRateLimit(key, rule);
      if (!limit.success) return rateLimitResponse(limit);
    }
    const result = await queueRecordRefresh(actor, target.contactId, target.provider, auto);
    if (!result) return crmNotFound();
    return result.queued ? crmAccepted(result) : crmJson(result);
  } catch (error) {
    return crmErrorResponse(error);
  }
}
