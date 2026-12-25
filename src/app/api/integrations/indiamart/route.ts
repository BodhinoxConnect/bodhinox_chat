// /api/integrations/indiamart (ie-g), admins only.
// GET: the connection, the auto-reply rule, the templates to choose from and the newest enquiries (no key, number, email or message text).
// POST { apiKey }: tests the key with IndiaMART and stores it encrypted. DELETE: disconnects.
// GET and POST answer 404 while INDIAMART_ENABLED is off; DELETE always works, so a key can be removed.
import { NextResponse } from 'next/server';
import { crmAdminMutation, crmAdminRead } from '@/lib/integrations/crm/routes';
import { indiamartEnabled } from '@/lib/integrations/indiamart/config';
import { connectIndiamart, disconnectIndiamart, getIndiamartSettings } from '@/lib/integrations/indiamart/connection';
import { indiamartErrorResponse, indiamartJson, indiamartNotFound, readIndiamartBody } from '@/lib/integrations/indiamart/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!indiamartEnabled()) return indiamartNotFound();
  try {
    return indiamartJson(await getIndiamartSettings(await crmAdminRead(request)));
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!indiamartEnabled()) return indiamartNotFound();
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    await connectIndiamart(actor, await readIndiamartBody(request));
    return indiamartJson(await getIndiamartSettings(actor));
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    await disconnectIndiamart(actor);
    return indiamartJson({ connection: null });
  } catch (error) {
    return indiamartErrorResponse(error);
  }
}
