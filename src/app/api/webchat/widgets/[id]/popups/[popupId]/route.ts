// /api/webchat/widgets/[id]/popups/[popupId] — one website pop-up (v2.2-f, WEBCHAT_POPUPS_ENABLED). Admins and owners only.
//   GET     200 { popup }
//   PATCH   any of the POST fields and position (0..9), at least one -> 200 { popup }
//   DELETE  soft delete -> 200 { ok: true }; its codes can no longer be claimed
// PATCH and DELETE need Origin + CSRF and write one audit row (ids and field names only).
// A pop-up of another widget or workspace is 404. 404 { error: 'Not found' } while either switch is off.
import { withTenant } from '@/lib/db/tenant';
import { webchatPopupsEnabled } from '@/lib/webchat/config';
import { forgetPublicPopups } from '@/lib/webchat/popup-codes';
import { deletePopup, getPopup, updatePopup } from '@/lib/webchat/popup-store';
import { parsePopupPatch } from '@/lib/webchat/popups';
import { forgetWidgetGate } from '@/lib/webchat/public-config';
import { WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, readJson, routeError, tenantOf } from '../../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string; popupId: string }> };

async function ids(params: Params['params']) {
  const { id, popupId } = await params;
  if (!isUuid(id) || !isUuid(popupId)) throw new WebchatError('not_found');
  return { id, popupId };
}

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, false, 'popups-read');
    if (session instanceof Response) return session;
    const { id, popupId } = await ids(params);
    return json({ popup: await withTenant(tenantOf(session), (tx) => getPopup(tx, session.accountId, id, popupId)) });
  } catch (error) {
    return routeError(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, true, 'popups-write');
    if (session instanceof Response) return session;
    const { id, popupId } = await ids(params);
    const patch = parsePopupPatch(await readJson(request));
    if (!patch) throw new WebchatError('invalid_request');
    const { popup, publicKey } = await withTenant(tenantOf(session), (tx) =>
      updatePopup(tx, { accountId: session.accountId, userId: session.userId }, id, popupId, patch));
    forgetWidgetGate(publicKey);
    forgetPublicPopups(id);
    return json({ popup });
  } catch (error) {
    return routeError(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, true, 'popups-write');
    if (session instanceof Response) return session;
    const { id, popupId } = await ids(params);
    const { publicKey } = await withTenant(tenantOf(session), (tx) =>
      deletePopup(tx, { accountId: session.accountId, userId: session.userId }, id, popupId));
    forgetWidgetGate(publicKey);
    forgetPublicPopups(id);
    return json({ ok: true });
  } catch (error) {
    return routeError(error);
  }
}
