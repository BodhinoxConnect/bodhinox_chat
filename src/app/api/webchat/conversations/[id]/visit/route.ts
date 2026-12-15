// GET /api/webchat/conversations/<id>/visit  the "Website visit" facts of one web chat (v1.2-w3), for
//   the inbox sidebar. Any member (viewer and up), read as that member inside withTenant: RLS, agent
//   visibility and per-channel access decide what they may see. 200 { visit, can_link }
//   (v1.2-w5: visit.details holds the pre-chat form's consent, opt-in and typed phone, masked for a
//   member who may not see numbers; can_link = admin or owner, who may merge through /api/contacts/merge); 404 not_found for
//   anything else (malformed id, another channel or workspace, a chat the member may not see).
//   Read-only, so no CSRF. 404 { error: 'Not found' } while WEBCHAT_ENABLED is off.
import { requireRole } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant } from '@/lib/db/tenant';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { webchatEnabled } from '@/lib/webchat/config';
import { getConversationVisit } from '@/lib/webchat/visit';
import { isUuid, json, off, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const { accountId, userId, role } = await requireRole('viewer');
    const { id } = await params;
    if (!isUuid(id)) return json({ error: 'not_found' }, 404);
    const visit = await withTenant({ accountId, userId, role }, async (tx) =>
      getConversationVisit(tx, accountId, id, await loadPhoneMask(tx, { accountId, userId, role })));
    if (!visit) return json({ error: 'not_found' }, 404);
    return json({ visit, can_link: hasMinRole(role, 'admin') });
  } catch (error) {
    return routeError(error);
  }
}
