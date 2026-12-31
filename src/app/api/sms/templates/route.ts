// /api/sms/templates (v2.3-a): the approved DLT templates.
//   GET   { templates }  agents and above (an agent gets the live ones only).
//   POST  { name, body, variables: [{ name, tag }], dlt_template_id, category, is_code?, sender_id, url_host? }  admins. 409 template_exists.
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { crmActorOf } from '@/lib/integrations/crm/routes';
import { smsChange, smsJson, smsRoute } from '@/lib/sms/routes';
import { listSmsTemplates, saveSmsTemplate } from '@/lib/sms/templates';

export const runtime = 'nodejs';

async function agentRead(request: Request) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('SMS templates require an agent role');
  return crmActorOf(session);
}

export const GET = (request: Request) => smsRoute(request, agentRead, async (actor) => smsJson({ templates: await listSmsTemplates(actor) }));

export const POST = (request: Request) => smsChange(request, async (actor, body) => smsJson({ template: await saveSmsTemplate(actor, null, body) }, 201));
