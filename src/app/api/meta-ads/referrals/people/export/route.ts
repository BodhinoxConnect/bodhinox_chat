// GET /api/meta-ads/referrals/people/export?adId&from&to&stage — admin: the people who came from chat ads as CSV. The same
// guards as /api/meta-ads/leads/export: the contact_export plan feature, the contacts.export permission, a rate limit, a row
// limit, and an audit row with the count only. 404 while AD_LEAD_DEALS_ENABLED is off. Not gated on Meta ads, like the list.
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { exportChatLeadsCsv } from '@/lib/meta-ads/chat-leads';
import { adLeadDealsEnabled } from '@/lib/meta-ads/config';
import { parseLeadsFilter } from '@/lib/meta-ads/leads';
import { leadDealsOf, leadsErrorResponse, NO_STORE } from '@/lib/meta-ads/leads-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!adLeadDealsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'contacts.export');
    // Admins are never masked; a custom role without access to contacts is.
    if (await resolvePhoneMask(tenantOf(ctx))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const limit = await checkRateLimit(`admin:metaChatLeadsExport:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const params = new URL(request.url).searchParams;
    const { csv } = await exportChatLeadsCsv({ ...tenantOf(ctx), userId: ctx.userId }, { ...parseLeadsFilter(params), deals: leadDealsOf(ctx, params) });
    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="chat-ad-leads-${new Date().toISOString().slice(0, 10)}.csv"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
