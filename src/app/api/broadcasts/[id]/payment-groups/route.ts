// GET /api/broadcasts/[id]/payment-groups (backlog 347): who paid after a campaign and who did not, by the one rule in
// lib/broadcasts/payment-groups. Agents and above, as for the campaign's orders; viewers get 403.
//   no query: 200 { groups: { paid, payment_pending, payment_failed, did_not_buy } }, how many contacts are in each.
//   ?group=<one of them>&offset=: 200 { contacts: [{ id, name, phone }], total }, newest contact first, 50 at a time: the
//   people of the segment made from that group, and those archived since, whom a segment leaves out. Numbers are masked for a member who may not see them.
//   400 for an unknown group or a bad offset; 404 for another workspace's campaign and for an
//   Instagram or SMS campaign (WhatsApp campaigns only: lib/broadcasts/payment-groups).
// 404 while CAMPAIGN_PAYMENT_RESULTS_ENABLED is off. Read only.
import { NextResponse } from 'next/server';

import { campaignUsable } from '@/lib/analytics/usable-channels';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { isPaymentGroup } from '@/lib/audience/outcomes';
import { pageContacts } from '@/lib/audience/segments';
import { requireRole } from '@/lib/auth/account';
import { paymentGroupCounts, paymentGroupsJitOff } from '@/lib/broadcasts/payment-groups';
import { campaignPaymentResultsEnabled } from '@/lib/broadcasts/payment-results-flag';
import { withTenant } from '@/lib/db/tenant';
import { isUuid } from '@/lib/inbox/labels';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';

export const runtime = 'nodejs';

const PAGE = 50;
const headers = { 'Cache-Control': 'private, no-store' };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!campaignPaymentResultsEnabled()) return fail('Not found', 404);
  try {
    const ctx = await requireRole('agent');
    const tenant = tenantOf(ctx);
    const { id } = await params;
    if (!isUuid(id)) return fail('Broadcast unavailable', 404);
    const asked = new URL(request.url).searchParams;
    const group = asked.get('group');
    const offset = asked.get('offset') ?? '0';
    if (group !== null && !isPaymentGroup(group)) return fail('Choose a payment group', 400);
    if (!/^\d{1,6}$/.test(offset)) return fail('Invalid offset', 400);
    const found = await withTenant(tenant, async (tx) => {
      const campaign = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM broadcasts WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid AND channel='whatsapp'`;
      if (!campaign.length || !(await campaignUsable(tx, ctx.accountId, id))) return null;
      await paymentGroupsJitOff(tx);
      if (!group) return { groups: await paymentGroupCounts(tx, ctx.accountId, id) };
      const page = await pageContacts(tx, ctx.accountId, { conditions: [{ field: 'campaign', broadcastId: id, op: group }] },
        { offset: Number(offset), limit: PAGE, archived: 'any', maskPhones: await loadPhoneMask(tx, tenant) });
      return { contacts: page.contacts.map(({ id: contactId, name, phone }) => ({ id: contactId, name, phone })), total: page.total };
    });
    return found ? NextResponse.json(found, { headers }) : fail('Broadcast unavailable', 404);
  } catch (error) {
    return audienceError(error);
  }
}
