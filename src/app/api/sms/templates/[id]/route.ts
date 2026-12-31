// /api/sms/templates/<id> (v2.3-a), admins.
//   PUT     the whole template, as POST /api/sms/templates takes it. An archived one answers 404.
//   DELETE  archives it (nothing is deleted).
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { smsChange, smsJson, smsRoute } from '@/lib/sms/routes';
import { archiveSmsTemplate, saveSmsTemplate, smsId } from '@/lib/sms/templates';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

export const PUT = (request: Request, { params }: Context) => smsChange(request, async (actor, body) =>
  smsJson({ template: await saveSmsTemplate(actor, smsId((await params).id), body) }));

export const DELETE = (request: Request, { params }: Context) => smsRoute(request, crmAdminMutation, async (actor) => {
  await archiveSmsTemplate(actor, smsId((await params).id));
  return smsJson({ archived: true });
});
