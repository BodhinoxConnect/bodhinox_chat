// GET /api/segments/overview (any member) — every saved segment with its live match count,
// how many may receive marketing, and up to four matching contacts' names (the Contacts >
// Segments tab). A segment whose tag, list, field or campaign was deleted has null counts; one whose count failed or took
// too long has null counts and `unavailable: true`, and never fails the others.
// A viewer gets `unavailable: true` with `agents_only: true` for a segment with a campaign payment group, a member who may see
// only some chats `all_chats_only: true` for one with the condition "WhatsApp form".
// While RFM_SEGMENTS_ENABLED is on (v1.4-i) the answer also has `rfm`: the automatic best-customer groups with their
// counts for agents and above, null for a viewer (shop data). While it is off there is no such key.
// While AUDIENCE_TOOLS_ENABLED is on (v3.1-b) it also has `audience_tools: true` for agents and above.
import { NextResponse } from 'next/server';

import { getCurrentAccount } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { segmentCards } from '@/lib/audience/segments';
import { audienceToolsEnabled } from '@/lib/audience/tools-flag';
import { rfmOverview } from '@/lib/commerce/rfm';
import { rfmSegmentsEnabled } from '@/lib/commerce/rfm-config';
import { withTenant } from '@/lib/db/tenant';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const tenant = tenantOf(ctx);
    const segments = await segmentCards(tenant);
    const rfm = rfmSegmentsEnabled() && {
      rfm: hasMinRole(ctx.role, 'agent') ? await withTenant(tenant, (tx) => rfmOverview(tx, tenant.accountId)) : null,
    };
    const tools = audienceToolsEnabled() && hasMinRole(ctx.role, 'agent');
    return NextResponse.json({ segments, ...rfm, ...(tools && { audience_tools: true }) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    return audienceError(err);
  }
}
