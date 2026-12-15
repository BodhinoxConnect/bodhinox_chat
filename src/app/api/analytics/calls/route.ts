// GET /api/analytics/calls?preset=&from=&to=&number=
// The "Calls" report (v2.0-f, behind WHATSAPP_CALLING_ENABLED; 404 while it is off, before any session
// read): WhatsApp call counts, answer rate, talk time, time to answer, missed calls returned within an
// hour, by hour, weekday, teammate and number, with totals for the previous period
// (src/lib/analytics/calls.ts). Viewer and above, every plan; limited members see only their numbers.
// Calls are WhatsApp only, so the channel parameter is ignored. Counts and durations only, never a phone
// number, contact or call id.
import { NextResponse } from 'next/server';

import { callReport } from '@/lib/analytics/calls';
import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export async function GET(request: Request) {
  if (!callingEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params }) => {
    const previous = previousRange(range);
    return {
      previousRange: rangeSummary(previous),
      calls: await callReport(tx, accountId, range, previous, { whatsappConfigId: params.get('number') || null }),
    };
  });
}
