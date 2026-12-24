import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { NODE_KEY, parseStatsRange, readNodeStops } from '@/lib/flows/node-metrics';
import { FLOW_ID, flowVersionErrorResponse } from '@/lib/flows/version-http';

const t = getT('Api');

/**
 * GET /api/flows/[id]/node-stats/[nodeKey]?from=&to= (any member; V1 P3 row 9)
 *
 * The step drill-down: runs of this flow that stopped at the step (failed,
 * cancelled or timed out there) within the range, as counts by status and end
 * reason plus the ids of the newest 50. Range defaults to the last 30 days,
 * at most 90. While FLOW_SEND_FAILURE_PATH_ENABLED is on, `failure_path` counts
 * the sends that took the step's Failed path, by reason code (v1.3-f). Counts and run ids only, never contact data. A flow of another
 * workspace is 404 (RLS and the explicit account filter scope every read).
 */
export async function GET(request: Request, context: { params: Promise<{ id: string; nodeKey: string }> }) {
  const { id, nodeKey } = await context.params;
  try {
    await requireSession(request);
    const ctx = await requireRole('viewer');
    if (!FLOW_ID.test(id) || !NODE_KEY.test(nodeKey)) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    const range = parseStatsRange(new URL(request.url).searchParams);
    if (!range) return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 });
    const stops = await withTenant(tenantOf(ctx), (tx) => readNodeStops(tx, ctx.accountId, id, nodeKey, range));
    if (!stops) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    return NextResponse.json(stops, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    return flowVersionErrorResponse(err);
  }
}
