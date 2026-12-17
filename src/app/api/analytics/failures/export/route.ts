// GET /api/analytics/failures/export?preset=&from=&to=&channel=&number=
// The failure report as CSV (v1.1-g, behind FAILURE_REPORT_ENABLED; 404 while it is off). Reuses the
// JSON report's guards unchanged (an error status is passed through); machine ids and counts only.

import { failureReportCsv, type FailureReport } from '@/lib/analytics/failures';
import { failuresJson } from '../_report';

export async function GET(request: Request) {
  const res = await failuresJson(request);
  if (res.status !== 200) return res;
  const { failures } = (await res.json()) as { failures: FailureReport };
  return new Response(failureReportCsv(failures), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="failed-messages.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
