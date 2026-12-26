// GET /api/integrations/indiamart/leads?before=<id> (ie-g), admins only: the stored enquiries that belong to no contact, newest first, a
// page at a time, so an admin can delete one (DELETE leads/[id]). 404 while INDIAMART_ENABLED is off.
import { crmAdminRead } from '@/lib/integrations/crm/routes';
import { indiamartEnabled } from '@/lib/integrations/indiamart/config';
import { listUnlinkedIndiamartLeads } from '@/lib/integrations/indiamart/connection';
import { indiamartErrorResponse, indiamartJson, indiamartNotFound } from '@/lib/integrations/indiamart/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!indiamartEnabled()) return indiamartNotFound();
  try {
    return indiamartJson(await listUnlinkedIndiamartLeads(await crmAdminRead(request, 'viewer'), new URL(request.url).searchParams.get('before')));
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}
