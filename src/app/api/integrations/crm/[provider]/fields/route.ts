// GET /api/integrations/crm/<provider>/fields (v2.1-d): the CRM fields an admin may fill, by name and label. Asks the CRM.
// ?for=display (v2.1-h): every field that may be shown beside the chat instead.
// ?for=ai (v3.4-e): the fields the AI may propose a value for, with auto_allowed and auto_refused (why not); 503 not_enabled while AI_CRM_WRITE_ENABLED is off.
import { listCrmAiFields, listCrmFields } from '@/lib/integrations/crm/connection';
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
    const purpose = new URL(request.url).searchParams.get('for');
    if (purpose === 'ai') return crmJson({ fields: await listCrmAiFields(actor, provider) });
    return crmJson({ fields: await listCrmFields(actor, provider, purpose === 'display' ? 'display' : 'map') });
  } catch (error) {
    return crmErrorResponse(error);
  }
}
