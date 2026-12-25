// GET /api/integrations/email-tools/mailchimp/lists (v2.4-g), admin: the connected account's audiences { lists: [{ id, name }] }. 404 while off.
import { crmAdminRead } from '@/lib/integrations/crm/routes';
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { listMailchimpLists } from '@/lib/integrations/email-tools/connection';
import { emailToolErrorResponse, emailToolJson, emailToolNotFound } from '@/lib/integrations/email-tools/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  if (!emailToolsEnabled()) return emailToolNotFound();
  try {
    const actor = await crmAdminRead(request);
    return emailToolJson({ lists: await listMailchimpLists(actor) });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}
