// /api/integrations/clevertap (backlog 276), admins. 404 while CLEVERTAP_ENABLED is off, except DELETE.
//   GET     the connection (no passcode, no secret), what waits and the newest 20 webhook receipts.
//   POST    { region, projectId, passcode }  tests and stores them. { settings, secret }: the webhook secret of a new connection, once.
//   PATCH   { fields, events, take_opt_outs }  what may be sent, and whether an opt-out in CleverTap counts here.
//   DELETE  removes the connection and all that waits for it.
import { clevertapEnabled } from '@/lib/integrations/clevertap/config';
import { connectClevertap, disconnectClevertap, getClevertapSettings, saveClevertapChoices } from '@/lib/integrations/clevertap/connection';
import { clevertapChange, clevertapErrorResponse, clevertapJson, clevertapNotFound, readClevertapBody } from '@/lib/integrations/clevertap/routes';
import { crmAdminRead } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!clevertapEnabled()) return clevertapNotFound();
  try {
    return clevertapJson(await getClevertapSettings(await crmAdminRead(request)));
  } catch (error) {
    return clevertapErrorResponse(error);
  }
}

export const POST = (request: Request) => clevertapChange(request, async (actor) => {
  const { secret } = await connectClevertap(actor, await readClevertapBody(request));
  return { settings: await getClevertapSettings(actor), secret };
});

export const PATCH = (request: Request) => clevertapChange(request, async (actor) => {
  await saveClevertapChoices(actor, await readClevertapBody(request));
  return { settings: await getClevertapSettings(actor) };
});

export const DELETE = (request: Request) => clevertapChange(request, async (actor) => {
  await disconnectClevertap(actor);
  return { disconnected: true };
}, true);
