// PUT /api/integrations/indiamart/auto-reply (ie-g), admins only: the approved template a new enquiry gets, and the admin's confirmation
// that buyers may be messaged on WhatsApp (required to switch it on). 404 while INDIAMART_ENABLED is off.
import { NextResponse } from 'next/server';
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { indiamartEnabled } from '@/lib/integrations/indiamart/config';
import { getIndiamartSettings, saveIndiamartRule } from '@/lib/integrations/indiamart/connection';
import { indiamartErrorResponse, indiamartJson, indiamartNotFound, readIndiamartBody } from '@/lib/integrations/indiamart/routes';

export const runtime = 'nodejs';

export async function PUT(request: Request) {
  if (!indiamartEnabled()) return indiamartNotFound();
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    await saveIndiamartRule(actor, await readIndiamartBody(request));
    return indiamartJson(await getIndiamartSettings(actor));
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}
