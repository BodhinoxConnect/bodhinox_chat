// /api/webchat/widgets/[id]/duplicate — copies a website chat widget (v1.2-w7). Admins and owners only.
//   POST    (no body) -> 201 { widget }: the same domains, files setting, look, display rules and pre-chat
//           form under a new public key, switched off, named '<name> (2)'. Needs Origin + CSRF; the same
//           rate limit as creating a widget. 402 plan_limit (no web_chat feature, or no room under
//           web_widgets); 409 duplicate_name when every numbered name up to (20) is taken.
// A malformed id, a deleted widget or another workspace's widget is 404 not_found.
// 404 { error: 'Not found' } while WEBCHAT_ENABLED is off.
import { withTenant } from '@/lib/db/tenant';
import { webchatEnabled } from '@/lib/webchat/config';
import { duplicateWidget, WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, routeError, tenantOf } from '../../../_lib/route';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!webchatEnabled()) return off();
    const session = await admin(request, true, 'create');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const widget = await withTenant(tenantOf(session), (tx) =>
      duplicateWidget(tx, { accountId: session.accountId, userId: session.userId }, id));
    return json({ widget }, 201);
  } catch (error) {
    return routeError(error);
  }
}
