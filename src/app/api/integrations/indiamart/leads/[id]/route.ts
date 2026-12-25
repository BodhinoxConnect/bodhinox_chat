// DELETE /api/integrations/indiamart/leads/[id] (ie-g), admins only: empties one enquiry (for example on a data-erasure request) and keeps
// its id as a tombstone, so a later pull never brings it back. Audited without content. Works while INDIAMART_ENABLED is off.
import { NextResponse } from 'next/server';
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { eraseIndiamartLead } from '@/lib/integrations/indiamart/connection';
import { indiamartErrorResponse, indiamartJson, indiamartNotFound } from '@/lib/integrations/indiamart/routes';

export const runtime = 'nodejs';

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    return (await eraseIndiamartLead(actor, (await params).id)) ? indiamartJson({ deleted: true }) : indiamartNotFound();
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}
