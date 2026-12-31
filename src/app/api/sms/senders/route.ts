// /api/sms/senders (v2.3-a), admins: the DLT headers, typed without the operator's ending.
//   GET    { senders }
//   POST   { header, use }        adds one. 409 sender_exists.
//   PATCH  { id, archived }       archives it or brings it back. 409 sender_in_use while a live template uses it.
import { crmAdminRead } from '@/lib/integrations/crm/routes';
import { smsChange, smsJson, smsRoute } from '@/lib/sms/routes';
import { addSmsSender, archiveSmsSender, listSmsSenders } from '@/lib/sms/templates';

export const runtime = 'nodejs';

export const GET = (request: Request) => smsRoute(request, crmAdminRead, async (actor) => smsJson({ senders: await listSmsSenders(actor) }));

export const POST = (request: Request) => smsChange(request, async (actor, body) => smsJson({ sender: await addSmsSender(actor, body) }, 201));

export const PATCH = (request: Request) => smsChange(request, async (actor, body) => smsJson({ sender: await archiveSmsSender(actor, body) }));
