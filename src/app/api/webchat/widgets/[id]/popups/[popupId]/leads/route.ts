// GET /api/webchat/widgets/[id]/popups/[popupId]/leads — the newest 50 codes of one pop-up (v2.2-f, WEBCHAT_POPUPS_ENABLED).
//   200 { leads: [{ created_at, page_path, status: waiting|claimed|duplicate|expired, contact_id, typed_phone }] }
//   Admins and owners only (the row-level policy refuses everyone else too). typed_phone is what a visitor typed: not
//   verified, never messaged. 404 for another workspace's pop-up and while either switch is off.
import { withTenant } from '@/lib/db/tenant';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { webchatPopupsEnabled } from '@/lib/webchat/config';
import { getPopup, listPopupLeads } from '@/lib/webchat/popup-store';
import { WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, routeError, tenantOf } from '../../../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string; popupId: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatPopupsEnabled()) return off();
    const session = await admin(request, false, 'popups-read');
    if (session instanceof Response) return session;
    const { id, popupId } = await params;
    if (!isUuid(id) || !isUuid(popupId)) throw new WebchatError('not_found');
    const leads = await withTenant(tenantOf(session), async (tx) => {
      await getPopup(tx, session.accountId, id, popupId);
      const mask = await loadPhoneMask(tx, tenantOf(session));
      return (await listPopupLeads(tx, session.accountId, popupId)).map((lead) =>
        mask ? { ...lead, typed_phone: maskContactIdentifier(lead.typed_phone) } : lead);
    });
    return json({ leads });
  } catch (error) {
    return routeError(error);
  }
}
