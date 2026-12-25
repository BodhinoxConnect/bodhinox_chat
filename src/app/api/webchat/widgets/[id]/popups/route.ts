// /api/webchat/widgets/[id]/popups — a widget's website pop-ups (v2.2-f, WEBCHAT_POPUPS_ENABLED). Admins and owners only.
//   GET   200 { popups: [{ ..., stats: { codes, claimed } }], numbers: [{ id, phone }] }
//   POST  { name, kind, enabled, whatsapp_config_id, content, rules, message_text, reply_text } (exactly these keys,
//         src/lib/webchat/popups.ts) -> 201 { popup }. Needs Origin + CSRF; one audit row (ids only).
//         400 invalid_request | number_not_found; 402 plan_limit; 409 popup_limit (ten per widget).
// A malformed id, a deleted widget or another workspace's is 404. 404 { error: 'Not found' } while either switch is off.
import { withTenant } from '@/lib/db/tenant';
import { webchatPopupsEnabled } from '@/lib/webchat/config';
import { forgetPublicPopups } from '@/lib/webchat/popup-codes';
import { createPopup, listPopupNumbers, listPopups } from '@/lib/webchat/popup-store';
import { parsePopupInput } from '@/lib/webchat/popups';
import { forgetWidgetGate } from '@/lib/webchat/public-config';
import { WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, readJson, routeError, tenantOf } from '../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, false, 'popups-read');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    return json(await withTenant(tenantOf(session), async (tx) => ({
      popups: await listPopups(tx, session.accountId, id), numbers: await listPopupNumbers(tx, session.accountId) })));
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, true, 'popups-write');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const input = parsePopupInput(await readJson(request));
    if (!input) throw new WebchatError('invalid_request');
    const { popup, publicKey } = await withTenant(tenantOf(session), (tx) =>
      createPopup(tx, { accountId: session.accountId, userId: session.userId }, id, input));
    forgetWidgetGate(publicKey);
    forgetPublicPopups(id);
    return json({ popup }, 201);
  } catch (error) {
    return routeError(error);
  }
}
