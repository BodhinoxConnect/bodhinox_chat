// GET /api/integrations/email-tools (v2.4-g), admin: { connection } (no key, no data centre) or { connection: null }. 404 while switched off.
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { getEmailToolConnection } from '@/lib/integrations/email-tools/connection';
import { emailToolErrorResponse, emailToolJson, emailToolNotFound } from '@/lib/integrations/email-tools/routes';
import { crmAdminRead } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!emailToolsEnabled()) return emailToolNotFound();
  try {
    const actor = await crmAdminRead(request);
    return emailToolJson({ connection: await getEmailToolConnection(actor) });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}
