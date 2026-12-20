// GET /api/commerce/link-page/stats?days=7|30|90 (v2.4-e2, only while LINK_PAGE_V2_ENABLED is on; 404 otherwise): the link
// page's click counts per UTC day and per link, product, post and the Visit shop button (agents and above).
// 200 { stats: { total, days: [{ day, clicks }], targets: [{ key, kind, label, clicks }] } }. Any other days value is 400.
import { NextResponse } from 'next/server';
import { getLinkPageStats, parseStatsRange } from '@/lib/commerce/link-page-analytics';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { readerOf } from '@/lib/commerce/marketing-http';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';

export async function GET(request: Request) {
  try {
    if (!linkPageV2Enabled()) throw new StoreError('not_found');
    const ctx = await readerOf();
    const days = parseStatsRange(new URL(request.url).searchParams.get('days') ?? '30');
    if (!days) throw new StoreError('invalid', { field: 'days' });
    return NextResponse.json({ stats: await getLinkPageStats(ctx, days) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
