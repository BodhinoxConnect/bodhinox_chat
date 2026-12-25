// GET /api/webchat/widgets/[id]/install-check — Settings › Website chat › "Check the installation"
//   (v1.2-w4). Admins and owners only. 200 { install: { enabled, has_domains, seen, last_seen_at, host,
//   sessions_24h } }. Read-only (no CSRF needed); never fetches the customer's site. A malformed id, a
//   deleted widget or another workspace's widget is 404 not_found. 404 { error: 'Not found' } while
//   WEBCHAT_ENABLED is off, before the session is read.
import { withTenant } from '@/lib/db/tenant';
import { webchatEnabled } from '@/lib/webchat/config';
import { getInstallCheck } from '@/lib/webchat/install-check';
import { WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, routeError, tenantOf } from '../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, false, 'read');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const install = await withTenant(tenantOf(session), (tx) => getInstallCheck(tx, session.accountId, id));
    return json({ install });
  } catch (error) {
    return routeError(error);
  }
}
