// /api/integrations/email-tools/mailchimp (v2.4-g), admin with Origin and CSRF proof, bodies of at most 4 KB.
//   POST    { apiKey }  tests the key with Mailchimp, then stores it encrypted. Answers the connection, never the key. 400 invalid_key.
//   PATCH   { listId }  the audience new leads go to (one of the account's own).
//   DELETE  removes the key and the push log. Works while the switch is off; POST and PATCH answer 404 then.
import { NextResponse } from 'next/server';
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { emailToolsEnabled } from '@/lib/integrations/email-tools/config';
import { chooseMailchimpList, connectMailchimp, disconnectEmailTool } from '@/lib/integrations/email-tools/connection';
import { emailToolErrorResponse, emailToolJson, emailToolNotFound, readEmailToolBody } from '@/lib/integrations/email-tools/routes';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  if (!emailToolsEnabled()) return emailToolNotFound();
  try {
    const actor = await crmAdminMutation(request, 'admin');
    if (actor instanceof NextResponse) return actor;
    return emailToolJson({ connection: await connectMailchimp(actor, await readEmailToolBody(request)) });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  if (!emailToolsEnabled()) return emailToolNotFound();
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    return emailToolJson({ connection: await chooseMailchimpList(actor, await readEmailToolBody(request)) });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    await disconnectEmailTool(actor);
    return emailToolJson({ disconnected: true });
  } catch (error) {
    return emailToolErrorResponse(error);
  }
}
