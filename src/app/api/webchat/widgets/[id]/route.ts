// /api/webchat/widgets/[id] — one website chat widget (V1.2, wave 1). Admins and owners only.
//   GET     200 { widget } (with settings, appearance, display_rules, prechat_form)
//   PATCH   { name?, enabled?, allowed_domains?, visitor_uploads?, prechat_form?, appearance?,
//           display_rules? } (at least one)
//           -> 200 { widget }.
//           Needs Origin + CSRF. visitor_uploads (v1.2-w3, boolean) sets settings.visitor_uploads:
//           whether visitors may attach files; audited as the field name only.
//           prechat_form (v1.2-w5) is the whole pre-chat form (src/lib/webchat/prechat.ts); the server
//           sets the consent version and keeps the earlier wordings; each question's field_id must be a
//           text custom field of this workspace. Audited as the field name only.
//           appearance (v1.2-w6) is the whole look and texts (src/lib/webchat/appearance.ts): its pictures
//           must be images of this workspace's media library (400 invalid_image), and switching
//           hide_branding on needs the web_chat_unbranded feature (402). Audited as the field name only.
//           display_rules (v1.2-w7) is the whole object of src/lib/webchat/display-rules.ts (pages, devices,
//           position, launcher, auto-open, teaser, schedule). Audited as the field name only.
//           400 invalid_request | invalid_domain | invalid_image; 402 plan_limit (anything but switching it off needs
//           the web_chat feature); 409 duplicate_name.
//   DELETE  soft delete -> 200 { ok: true }. Needs Origin + CSRF.
// A malformed id, a deleted widget or another workspace's widget is 404 not_found.
// 404 { error: 'Not found' } on every method while WEBCHAT_ENABLED is off.
import { withTenant } from '@/lib/db/tenant';
import { webchatEnabled } from '@/lib/webchat/config';
import { forgetWidgetGate } from '@/lib/webchat/public-config';
import { deleteWidget, getWidget, parseWidgetPatch, updateWidget, WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, readJson, routeError, tenantOf } from '../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, false, 'read');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const widget = await withTenant(tenantOf(session), (tx) => getWidget(tx, session.accountId, id));
    return json({ widget });
  } catch (error) {
    return routeError(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, true, 'update');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const patch = parseWidgetPatch(await readJson(request));
    const widget = await withTenant(tenantOf(session), (tx) =>
      updateWidget(tx, { accountId: session.accountId, userId: session.userId }, id, patch));
    forgetWidgetGate(widget.public_key);
    return json({ widget });
  } catch (error) {
    return routeError(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, true, 'delete');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    await withTenant(tenantOf(session), (tx) => deleteWidget(tx, { accountId: session.accountId, userId: session.userId }, id));
    return json({ ok: true });
  } catch (error) {
    return routeError(error);
  }
}
