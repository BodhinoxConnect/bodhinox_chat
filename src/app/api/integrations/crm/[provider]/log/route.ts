// GET /api/integrations/crm/<provider>/log?page=0 (v2.1-d): what was sent and how it ended, newest first, for admins.
import { listCrmLog } from '@/lib/integrations/crm/log';
import { crmAdminRead, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  try {
    const actor = await crmAdminRead(request);
    const provider = await crmProviderOf(params);
    if (!provider) return crmNotFound();
    return crmJson(await listCrmLog(actor, provider, Number(new URL(request.url).searchParams.get('page') ?? 0)));
  } catch (error) {
    return crmErrorResponse(error);
  }
}
