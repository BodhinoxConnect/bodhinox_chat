// /api/integrations/crm/<provider>/backfill (left-b): "Send existing contacts", for admins. 404 while CRM_BACKFILL_ENABLED is off.
//   GET     how many contacts a run would send, which fields, and the latest run
//   POST    starts a run (Origin and CSRF proof): 202 { run }, 409 backfill_running while one is running
//   DELETE  stops the running run; the contacts of the current page still go out
import { NextResponse } from 'next/server';
import { previewCrmBackfill, startCrmBackfill, stopCrmBackfill } from '@/lib/integrations/crm/backfill';
import { crmBackfillEnabled } from '@/lib/integrations/crm/config';
import { crmAccepted, crmAdminMutation, crmAdminRead, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';
type Context = { params: Promise<{ provider: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const provider = await crmProviderOf(params);
    if (!provider || !crmBackfillEnabled()) return crmNotFound();
    return crmJson(await previewCrmBackfill(await crmAdminRead(request), provider));
  } catch (error) {
    return crmErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const provider = await crmProviderOf(params);
    if (!provider || !crmBackfillEnabled()) return crmNotFound();
    const actor = await crmAdminMutation(request, 'admin');
    if (actor instanceof NextResponse) return actor;
    return crmAccepted({ run: await startCrmBackfill(actor, provider) });
  } catch (error) {
    return crmErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    const provider = await crmProviderOf(params);
    if (!provider || !crmBackfillEnabled()) return crmNotFound();
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    return (await stopCrmBackfill(actor, provider)) ? crmJson({ stopped: true }) : crmNotFound();
  } catch (error) {
    return crmErrorResponse(error);
  }
}
