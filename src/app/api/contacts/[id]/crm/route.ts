// GET /api/contacts/<id>/crm (v2.1-h, any member): { records } - the stored details of the contact in each connected CRM that is switched on
// here. Reads our own copy; never asks the CRM. Nothing switched on: an empty list. Another workspace's contact is 404.
import { UUID_RE } from '@/lib/contacts/profile';
import { getCrmPanel } from '@/lib/integrations/crm/record-panel';
import { crmActorOf, crmErrorResponse, crmJson, crmNotFound } from '@/lib/integrations/crm/routes';
import { requireSession } from '@/lib/auth/session';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = crmActorOf(await requireSession(request));
    const { id } = await params;
    if (!UUID_RE.test(id)) return crmNotFound();
    const records = await getCrmPanel(actor, id);
    return records ? crmJson({ records }) : crmNotFound();
  } catch (error) {
    return crmErrorResponse(error);
  }
}
