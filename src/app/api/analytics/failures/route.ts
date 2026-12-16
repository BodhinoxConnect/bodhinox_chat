// GET /api/analytics/failures?preset=&from=&to=&channel=&number=
// The "Failed messages" report (v1.1-g, behind FAILURE_REPORT_ENABLED; 404 while it is off): why the
// workspace's outgoing messages failed in the range, by Meta error code, reason group and the Meta
// limits (src/lib/analytics/failures.ts). Viewer and above, every plan; limited members see only their
// numbers and accounts. Counts and machine ids only, never Meta's text or message content.

import { failuresJson } from './_report';

export async function GET(request: Request) {
  return failuresJson(request);
}
