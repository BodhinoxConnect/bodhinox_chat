// GET /api/whatsapp/numbers[?connected=1] — the workspace's WhatsApp numbers,
// default first (any member: the inbox filter and the campaign and flow pickers
// use it). Answers { numbers: WhatsAppNumberDto[] }; every entry carries
// `removed` (true for a number an admin disconnected, which stays listed so
// records that still point at it can name it). `?connected=1` leaves those
// out. Never includes access or verify tokens: the list comes from
// listNumbers' fixed select and toNumberDto's allow-list. Each entry also says
// whether the caller may work on it (`accessible`, per-channel team access): the
// new-message "Send from" picker lists only those; the send route enforces it.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { toNumberDto } from '@/lib/whatsapp/number-admin';
import { listNumbers } from '@/lib/whatsapp/numbers';
import { allowsNumber, loadChannelAccess } from '@/lib/inbox/channel-access';

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const connectedOnly = ['1', 'true'].includes(new URL(request.url).searchParams.get('connected') ?? '');
    const tenant = tenantOf(ctx);
    const numbers = await withTenant(tenant, async (tx) => {
      const access = await loadChannelAccess(tx, tenant);
      return (await listNumbers(tx, ctx.accountId)).map((n) => ({ ...toNumberDto(n), accessible: allowsNumber(access, n.id) }));
    });
    return NextResponse.json(
      { numbers: connectedOnly ? numbers.filter((n) => !n.removed) : numbers },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
