// GET /api/integrations/crm: the CRMs that can be connected here or are connected (v2.1-d). Any member; only an admin gets the settings.
// 404 while no CRM is switched on and none is stored, so Settings shows nothing.
import { requireSession } from '@/lib/auth/session';
import { listCrmProviders } from '@/lib/integrations/crm/connection';
import { crmActorOf, crmErrorResponse, crmJson, crmNotFound } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const providers = await listCrmProviders(crmActorOf(await requireSession(request)));
    return providers.length ? crmJson({ providers }) : crmNotFound();
  } catch (error) {
    return crmErrorResponse(error);
  }
}
