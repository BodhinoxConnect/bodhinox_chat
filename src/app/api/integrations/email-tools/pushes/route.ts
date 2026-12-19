// GET /api/integrations/email-tools/pushes (v2.4-g), admin: the newest 50 pushes (source, status, code, time; no email). 404 while off.
import { crmAdminRead } from '@/lib/integrations/crm/routes';
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { listEmailToolPushes } from '@/lib/integrations/email-tools/connection';
import { emailToolErrorResponse, emailToolJson, emailToolNotFound } from '@/lib/integrations/email-tools/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!emailToolsEnabled()) return emailToolNotFound();
  try {
    const actor = await crmAdminRead(request);
    return emailToolJson({ pushes: await listEmailToolPushes(actor) });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}
