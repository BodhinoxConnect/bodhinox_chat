// /api/webchat/widgets — the workspace's website chat widgets (V1.2, wave 1). Admins and owners only.
//   GET   200 { widgets: [{ id, name, public_key, enabled, allowed_domains, created_at, updated_at }],
//             limit: number | null (plan web_widgets), unbranded: boolean (plan web_chat_unbranded), embedOrigin }
//   POST  { name, allowed_domains? } -> 201 { widget } (with settings, appearance, display_rules,
//         prechat_form). Needs Origin + CSRF proof. 400 invalid_request | invalid_domain;
//         402 plan_limit (no web_chat feature or at the web_widgets limit); 409 duplicate_name.
// 404 { error: 'Not found' } on every method while WEBCHAT_ENABLED is off.
import { appOrigin } from '@/lib/broadcasts/tracking';
import { getEntitlements } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { webchatEnabled } from '@/lib/webchat/config';
import { createWidget, listWidgets, parseWidgetCreate } from '@/lib/webchat/widgets';
import { admin, json, off, readJson, routeError, tenantOf } from '../_lib/route';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, false, 'list');
    if (session instanceof Response) return session;
    const body = await withTenant(tenantOf(session), async (tx) => {
      const widgets = await listWidgets(tx, session.accountId);
      const { features, limits } = await getEntitlements(tx, session.accountId);
      return { widgets, limit: limits.web_widgets, unbranded: features.web_chat_unbranded === true };
    });
    return json({ ...body, embedOrigin: appOrigin() });
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, true, 'create');
    if (session instanceof Response) return session;
    const input = parseWidgetCreate(await readJson(request));
    const widget = await withTenant(tenantOf(session), (tx) =>
      createWidget(tx, { accountId: session.accountId, userId: session.userId }, input));
    return json({ widget }, 201);
  } catch (error) {
    return routeError(error);
  }
}
