// GET /api/broadcasts/list-tools — what the campaign wizard needs for its list tools (ie-b): the suggested country code
// and the paste limit. 404 while CAMPAIGN_LIST_TOOLS_ENABLED is off, which is how the wizard knows to show nothing new.
import { NextResponse } from 'next/server';
import { callingCodeForPhone } from '@/lib/analytics/rate-card';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { PASTE_LIMITS } from '@/lib/broadcast-csv';
import { campaignListToolsEnabled } from '@/lib/broadcasts/list-tools-flag';
import { withTenant } from '@/lib/db/tenant';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!campaignListToolsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaigns require an agent role');
    const [number] = await withTenant({ accountId: session.accountId, userId: session.userId, role: session.role }, (tx) =>
      tx.$queryRaw<{ display_phone_number: string | null }[]>`
        SELECT display_phone_number FROM whatsapp_config WHERE account_id=${session.accountId}::uuid AND status='connected'
        ORDER BY is_default DESC NULLS LAST, created_at LIMIT 1`);
    return NextResponse.json({
      default_country_code: number?.display_phone_number ? callingCodeForPhone(number.display_phone_number) : null,
      paste_limit: PASTE_LIMITS.numbers,
    }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
