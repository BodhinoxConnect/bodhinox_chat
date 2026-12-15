// GET /api/analytics/calls?preset=&from=&to=&number=
// The "Calls" report (v2.0-f, behind WHATSAPP_CALLING_ENABLED; 404 while it is off, before any session
// read): WhatsApp call counts, answer rate, talk time, time to answer, missed calls returned within an
// hour, by hour, weekday, teammate and number, with totals for the previous period
// (src/lib/analytics/calls.ts). Viewer and above, every plan; limited members see only their numbers.
// The per-teammate breakdown needs the advanced_reports plan feature, like the Team tab: without it
// `agents` is empty and `agentsLocked` is true. `numbers` lists the workspace's numbers for the filter
// (same list as the Overview), so the filter works when this page is opened directly.
// Calls are WhatsApp only, so the channel parameter is ignored. Counts and durations only, never a phone
// number, contact or call id.
import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';

import { callReport } from '@/lib/analytics/calls';
import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { getEntitlements } from '@/lib/billing/entitlements';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export async function GET(request: Request) {
  if (!callingEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params }) => {
    const previous = previousRange(range);
    const agentsLocked = !(await getEntitlements(tx, accountId)).features.advanced_reports;
    const calls = await callReport(tx, accountId, range, previous, { whatsappConfigId: params.get('number') || null },
      { agents: !agentsLocked });
    const numbers = await tx.$queryRaw<{ id: string; label: string | null; isDefault: boolean }[]>(Prisma.sql`
      SELECT id, display_name AS label, is_default AS "isDefault" FROM whatsapp_config
      WHERE account_id=${accountId}::uuid ORDER BY is_default DESC, created_at, id LIMIT 50`);
    return { previousRange: rangeSummary(previous), calls, agentsLocked, numbers };
  });
}
