import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dmVariationsEnabled } from '@/lib/flows/dm-variations-flag';
import { FLOW_ID, flowVersionErrorResponse } from '@/lib/flows/version-http';
import { readWordingStats } from '@/lib/flows/wordings';

const t = getT('Api');

/**
 * GET /api/flows/[id]/wording-stats (any member; left-c, DM_VARIATIONS_ENABLED)
 *
 * { stats: { [node_key]: [{ index, sends, replies }] } }: how often each wording of a DM step
 * was sent and got a first reply within 24 hours. Counts only, never contact data. 404 while the
 * switch is off and for a flow of another workspace.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const notFound = () => NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  if (!dmVariationsEnabled()) return notFound();
  const { id } = await context.params;
  try {
    const ctx = await requireRole('viewer');
    if (!FLOW_ID.test(id)) return notFound();
    const stats = await withTenant(tenantOf(ctx), (tx) => readWordingStats(tx, ctx.accountId, id));
    return stats ? NextResponse.json({ stats }, { headers: { 'Cache-Control': 'private, no-store' } }) : notFound();
  } catch (err) {
    return flowVersionErrorResponse(err);
  }
}
