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
//           ai_replies (v1.5-i, boolean) and ai_daily_cap (v1.5-i, integer 1..5000) set settings.ai_replies and
//           settings.ai_daily_cap: whether the AI answers this widget's visitors and its replies per 24 hours; 400 while
//           WEBCHAT_AI_ENABLED is off; switching ai_replies on needs the ai_assistant feature (402). Audited as the field names only.
//           ai_display_name (v1.5-j, text 1..40, '' or null clears) and ai_avatar (v1.5-j, a media id or null) set
//           settings.ai_display_name / settings.ai_avatar: the AI's name and picture in the widget; the avatar must be an
//           image of this workspace's media library (400 invalid_image); 400 while WEBCHAT_AI_ENABLED is off. Field names only.
//           400 invalid_request | invalid_domain | invalid_image; 402 plan_limit (anything but switching it off needs
//           the web_chat feature); 409 duplicate_name.
//   GET and PATCH add widget.ai_available: true only while WEBCHAT_AI_ENABLED is on (v1.5-i), and widget.popups_available: true
//   only while WEBCHAT_POPUPS_ENABLED is on (v2.2-f).
//   DELETE  soft delete -> 200 { ok: true }. Needs Origin + CSRF.
// A malformed id, a deleted widget or another workspace's widget is 404 not_found.
// 404 { error: 'Not found' } on every method while WEBCHAT_ENABLED is off.
import { withTenant } from '@/lib/db/tenant';
import { webchatAiEnabled, webchatEnabled, webchatPopupsEnabled } from '@/lib/webchat/config';
import { forgetWidgetGate } from '@/lib/webchat/public-config';
import { deleteWidget, getWidget, parseWidgetPatch, updateWidget, WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, readJson, routeError, tenantOf } from '../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

/** v1.5-i: the settings page shows the AI replies option only while WEBCHAT_AI_ENABLED is on. */
const withAi = <T extends object>(widget: T): T => (webchatAiEnabled() ? { ...widget, ai_available: true } : widget);
/** v2.2-f: and the Pop-ups tab only while WEBCHAT_POPUPS_ENABLED is on. */
const withSwitches = <T extends object>(widget: T): T => withAi(webchatPopupsEnabled() ? { ...widget, popups_available: true } : widget);

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, false, 'read');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const widget = await withTenant(tenantOf(session), (tx) => getWidget(tx, session.accountId, id));
    return json({ widget: withSwitches(widget) });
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
    return json({ widget: withSwitches(widget) });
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
