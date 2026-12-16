// GET /api/analytics/webchat/export?preset=&from=&to=&widget= (v1.2-w8, behind WEBCHAT_ENABLED): the
// website chat report as CSV. Reuses the JSON report's guards (an error status is passed through).
import { webchatReportCsv, type WebchatReport } from '@/lib/webchat/report';
import { webchatJson } from '../_report';

export async function GET(request: Request) {
  const res = await webchatJson(request, { summary: false });
  if (res.status !== 200) return res;
  const { webchat } = (await res.json()) as { webchat: WebchatReport };
  return new Response(webchatReportCsv(webchat), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="website-chat.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
