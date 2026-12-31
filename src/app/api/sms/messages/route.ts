// GET /api/sms/messages (v2.3-a), admins: { messages }, the newest 50, or with ?id=<message id> that one (an empty list when it is not here).
import { crmAdminRead } from '@/lib/integrations/crm/routes';
import { smsJson, smsRoute } from '@/lib/sms/routes';
import { listSmsMessages } from '@/lib/sms/send';
import { smsId } from '@/lib/sms/templates';

export const runtime = 'nodejs';

export const GET = (request: Request) => smsRoute(request, crmAdminRead, async (actor) => {
  const id = new URL(request.url).searchParams.get('id');
  return smsJson({ messages: await listSmsMessages(actor, id === null ? null : smsId(id)) });
});
