import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { withTenant } from '@/lib/db/tenant'
import { getT } from '@/lib/i18n/translate'
import { logAiEvent } from '@/lib/ai/log'
import { aiUsageMonthGroups, readUsageSummary, usageCsv } from '@/lib/ai/usage-summary'

const t = getT('Api')

/**
 * GET /api/ai/usage  (admin+)            this billing month's AI usage as JSON
 * GET /api/ai/usage?format=csv  (admin+) the month's rows as a CSV download
 *
 * Credits used of the plan (plus packs), tokens used of the cap, and the month
 * by feature (replies, helpers, knowledge indexing), by day and by model, plus
 * which key the AI runs on, and when credits and tokens run out at this pace
 * (runs_out_at, null when there is nothing to warn about). Admin-only, matching the `ai_usage_log` SELECT
 * policy. Credits and tokens only: what a call cost in money is platform-only
 * (the app role cannot read those columns), so it is never in this response.
 */
export async function GET(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const csv = new URL(request.url).searchParams.get('format') === 'csv'
    try {
      if (csv) {
        const groups = await withTenant(tenantOf(ctx), (tx) => aiUsageMonthGroups(tx, ctx.accountId))
        return new NextResponse(usageCsv(groups), {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="ai-usage.csv"',
            'Cache-Control': 'no-store',
          },
        })
      }
      const summary = await withTenant(tenantOf(ctx), (tx) => readUsageSummary(tx, ctx.accountId))
      return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } })
    } catch (error) {
      logAiEvent({ feature: 'usage', reason: 'load_failed', accountId: ctx.accountId, error })
      return NextResponse.json({ error: t('ai.loadUsageFailed') }, { status: 500 })
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
