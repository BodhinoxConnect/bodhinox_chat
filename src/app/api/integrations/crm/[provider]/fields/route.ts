// GET /api/integrations/crm/<provider>/fields (v2.1-d): the CRM fields an admin may fill, by name and label. Asks the CRM.
// ?for=display (v2.1-h): every field that may be shown beside the chat instead.
import { listCrmFields } from '@/lib/integrations/crm/connection';
import { crmAdminRead, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  try {
    const actor = await crmAdminRead(request);
    const provider = await crmProviderOf(params);
    if (!provider) return crmNotFound();
    const limit = await checkRateLimit(`crm:${actor.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return crmJson({ fields: await listCrmFields(actor, provider, new URL(request.url).searchParams.get('for') === 'display' ? 'display' : 'map') });
  } catch (error) {
    return crmErrorResponse(error);
  }
}
