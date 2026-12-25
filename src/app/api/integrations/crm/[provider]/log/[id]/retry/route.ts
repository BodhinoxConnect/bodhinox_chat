// POST /api/integrations/crm/<provider>/log/<id>/retry (v2.1-d), admin with Origin and CSRF proof: sends one contact again. The job looks
// the person up first, so one who did arrive is linked, not added twice. 409 when the row is done or already running.
import { NextResponse } from 'next/server';
import { retryCrmLog } from '@/lib/integrations/crm/log';
import { crmAdminMutation, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request, { params }: { params: Promise<{ provider: string; id: string }> }) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    const provider = await crmProviderOf(params);
    const { id } = await params;
    if (!provider || !UUID.test(id)) return crmNotFound();
    return (await retryCrmLog(actor, provider, id)) ? crmJson({ queued: true }) : crmNotFound();
  } catch (error) {
    return crmErrorResponse(error);
  }
}
