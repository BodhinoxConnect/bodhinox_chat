// GET /api/ai/lead-rules (admins and owners, 'ai.settings') — the workspace's scoring rules for leads (v3.4-a):
//   200 { available, assessment, hot_from, rules: [{ text, points, enabled }] }
//   available: AI_HOT_LEADS_ENABLED is on. Off, `rules` still lists what is stored, but nothing uses it and PUT is 404.
//   assessment: 'on', or why no chat is assessed now: 'deployment_off', 'feature_off', 'not_configured', 'quota', 'no_permission'.
//   hot_from: the score a lead is hot from (LEAD_BOUNDS).
// PUT /api/ai/lead-rules — exactly { rules: [{ text, points, enabled }] }, the whole list in its order: at most 5, text 3 to 120
//   characters on one line, points a whole number from -20 to 20 and not 0. Replaces the stored list; audited as 'ai.lead_rules_updated'
//   without the texts. Calls no provider. 200 as GET; 400 { code: 'invalid' }; 404 { code: 'not_found' } while the switch is off; 429.
//   Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { readLeadRules, parseLeadRules, saveLeadRules } from '@/lib/ai/assess/lead-rules';
import { LEAD_BOUNDS } from '@/lib/ai/assess/temperature';
import { hotLeadsEnabled } from '@/lib/ai/hot-leads-flag';
import { isAiFeatureAvailable } from '@/lib/ai/settings';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Api');
const noStore = { 'Cache-Control': 'private, no-store' };

async function view(tx: TenantTransaction, ctx: Pick<AccountContext, 'accountId' | 'role'>) {
  const assess = await isAiFeatureAvailable(tx, ctx, 'assess');
  return {
    available: hotLeadsEnabled(),
    assessment: assess.ok ? 'on' : assess.reason,
    hot_from: LEAD_BOUNDS.hot[0],
    rules: await readLeadRules(tx, ctx.accountId),
  };
}

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    return NextResponse.json(await withTenant(tenantOf(ctx), (tx) => view(tx, ctx)), { headers: noStore });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    if (!hotLeadsEnabled()) return NextResponse.json({ error: t('common.notFound'), code: 'not_found' }, { status: 404 });
    const limit = await checkRateLimit(`ai-lead-rules:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const rules = parseLeadRules(await request.json().catch(() => null));
    if (!rules) return NextResponse.json({ error: t('common.invalidRequestBody'), code: 'invalid' }, { status: 400 });
    return NextResponse.json(await withTenant(tenantOf(ctx), async (tx) => {
      await saveLeadRules(tx, { accountId: ctx.accountId, userId: ctx.userId }, rules);
      return view(tx, ctx);
    }), { headers: noStore });
  } catch (error) {
    return toErrorResponse(error);
  }
}
