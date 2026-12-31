// /api/integrations/crm/<provider> (v2.1-d), admin with Origin and CSRF proof.
//   PATCH   { push_new_contacts?, field_map?, display_fields?: names[] (v2.1-h), chat_link_field?: name | null (v2.1-k) }
//           log_chats?, log_ai_summaries?: boolean (v2.1-i; 503 not_enabled while CRM_CHAT_LOG_ENABLED is off)
//           log_calls?, call_recording_links?: boolean (v2.1-j; 503 not_enabled while WHATSAPP_CALLING_ENABLED is off)
//           push_contact_changes?: boolean (left-b; 503 not_enabled while CRM_BACKFILL_ENABLED is off, 400 missing_scopes without change access)
//           ai_read_fields?: names[] among the shown fields (v3.4-d; 503 not_enabled while AI_CRM_READ_ENABLED is off, 400 for one that is not shown)
//           ai_write_fields?: { name, when?, auto? }[], at most 10 (v3.4-e; 503 not_enabled while AI_CRM_WRITE_ENABLED is off, 400 for a field the
//           server does not offer or may not be auto, 400 ai_list_too_long over 8,000 bytes, 400 missing_scopes without change access, 403 forbidden when anyone but the owner sets auto)
//   DELETE  removes the connection with its credentials, links and log. Works while the switch is off.
import { NextResponse } from 'next/server';
import { disconnectCrm, updateCrmSettings } from '@/lib/integrations/crm/connection';
import { crmAdminMutation, crmErrorResponse, crmJson, crmNotFound, crmProviderOf } from '@/lib/integrations/crm/routes';

export const runtime = 'nodejs';
type Context = { params: Promise<{ provider: string }> };

export async function PATCH(request: Request, { params }: Context) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    const provider = await crmProviderOf(params);
    if (!provider) return crmNotFound();
    return crmJson(await updateCrmSettings(actor, provider, await request.json().catch(() => null)));
  } catch (error) {
    return crmErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    const actor = await crmAdminMutation(request);
    if (actor instanceof NextResponse) return actor;
    const provider = await crmProviderOf(params);
    if (!provider) return crmNotFound();
    await disconnectCrm(actor, provider);
    return crmJson({ disconnected: true });
  } catch (error) {
    return crmErrorResponse(error);
  }
}
