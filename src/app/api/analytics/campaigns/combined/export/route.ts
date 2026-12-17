// GET /api/analytics/campaigns/combined/export?ids= or ?template=
// The combined campaign report as CSV (v1.3-p; 404 while the switch is off). Reuses the JSON report's guards
// unchanged (an error status is passed through); counts, machine ids and campaign names only.

import { combinedReportCsv, type CombinedReport } from '@/lib/broadcasts/combined-report';
import { combinedJson } from '../_report';

export async function GET(request: Request) {
  const res = await combinedJson(request);
  if (res.status !== 200) return res;
  const { combined } = (await res.json()) as { combined: CombinedReport };
  return new Response(combinedReportCsv(combined), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="campaigns-combined.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
