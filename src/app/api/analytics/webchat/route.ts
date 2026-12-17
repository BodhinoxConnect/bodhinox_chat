// GET /api/analytics/webchat?preset=&from=&to=&widget=&summary= (v1.2-w8, behind WEBCHAT_ENABLED): the
// website chat report. See _report.ts for the guards and src/lib/webchat/report.ts for the definitions.
import { webchatJson } from './_report';

export async function GET(request: Request) {
  return webchatJson(request);
}
