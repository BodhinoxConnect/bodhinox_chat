// GET /api/broadcasts/[id]/orders?limit=&cursor= (v3.1-c): the orders behind a campaign's order count, newest first, by
// the one rule in lib/broadcasts/attribution. Agents and above, as for GET /api/commerce/orders; viewers get 403.
//   200 { orders, next_cursor, total (first page only), capped }: each order has net_minor, its part of the campaign's
//   revenue (total less refunds); only the newest 1,000 are listed, capped says when
//   there are more. Phone numbers are masked for a member who may not see them. 400 for a bad limit or cursor; 404.
// 404 while CAMPAIGN_ORGANISE_ENABLED is off. Read only; src/proxy.ts checks the origin and CSRF header of every /api write.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { attributedOrderIds } from '@/lib/broadcasts/attribution';
import { campaignOrganiseEnabled } from '@/lib/broadcasts/organise-flag';
import { listOrders, orderErrorResponse, parseOrderFilters } from '@/lib/commerce/orders';
import { withTenant } from '@/lib/db/tenant';
import { isUuid } from '@/lib/inbox/labels';
import { maskEmbeddedContact, resolvePhoneMask } from '@/lib/inbox/masking-apply';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
const notFound = (error: string) => NextResponse.json({ error }, { status: 404, headers });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!campaignOrganiseEnabled()) return notFound('Not found');
  try {
    const ctx = await requireRole('agent');
    const tenant = tenantOf(ctx);
    const { id } = await params;
    if (!isUuid(id)) return notFound('Broadcast unavailable');
    // Paging only: this list takes no other filter from the URL.
    const asked = new URL(request.url).searchParams;
    const { limit, cursor } = parseOrderFilters(new URLSearchParams({ limit: asked.get('limit') ?? '', cursor: asked.get('cursor') ?? '' }));
    const found = await withTenant(tenant, async (tx) => {
      const campaign = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM broadcasts WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`;
      return campaign.length ? attributedOrderIds(tx, ctx.accountId, id) : null;
    });
    if (!found) return notFound('Broadcast unavailable');
    if (!found.ids.length) return NextResponse.json({ orders: [], next_cursor: null, total: 0, capped: false }, { headers });
    const page = await listOrders(tenant, { ids: found.ids, limit, cursor });
    const mask = await resolvePhoneMask(tenant);
    const orders = page.orders.map((order) => ({ ...order, net_minor: found.net[order.id] ?? 0 }));
    return NextResponse.json({
      ...page, orders: mask ? orders.map((order) => maskEmbeddedContact(order, true)) : orders, capped: found.capped,
    }, { headers });
  } catch (error) {
    return orderErrorResponse(error);
  }
}
