// /api/sms/connection (v2.3-a), admins.
//   GET     { connection } or { connection: null }; never the key.
//   POST    { account_sid, region, api_key, api_token, dlt_entity_id, daily_limit? } tests the key with the provider, then stores it encrypted.
//           Without api_key and api_token only dlt_entity_id and daily_limit of the present connection change.
//   DELETE  removes the key. Works while SMS_ENABLED is off; GET and POST answer 404 then.
import { crmAdminMutation, crmAdminRead } from '@/lib/integrations/crm/routes';
import { getSmsConnection, removeSmsConnection, saveSmsConnection } from '@/lib/sms/connection';
import { smsChange, smsJson, smsRoute } from '@/lib/sms/routes';

export const runtime = 'nodejs';

export const GET = (request: Request) => smsRoute(request, crmAdminRead, async (actor) => smsJson({ connection: await getSmsConnection(actor) }));

export const POST = (request: Request) => smsChange(request, async (actor, body) => smsJson({ connection: await saveSmsConnection(actor, body) }));

export const DELETE = (request: Request) => smsRoute(request, crmAdminMutation, async (actor) => {
  await removeSmsConnection(actor);
  return smsJson({ disconnected: true });
}, { whileOff: true });
