// ============================================================
// GET /api/account/api-log — the workspace's /api/v1 calls, newest first (admin+, v1.3-o)
//
// ?key_id=<uuid>&status=all|errors&cursor=<next_cursor>. Method, route template, status, duration,
// key and request id only. 404 while API_LOGS_ENABLED is off.
// ============================================================

import { NextResponse } from 'next/server';

import { apiLogsEnabled } from '@/lib/api/logs-config';
import { listApiRequestLog } from '@/lib/api/request-log';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  if (!apiLogsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: noStore });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:apiLog:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const query = new URL(request.url).searchParams;
    const keyId = query.get('key_id');
    if (keyId && !UUID.test(keyId))
      return NextResponse.json({ error: "'key_id' must be an API key id" }, { status: 400, headers: noStore });
    const page = await listApiRequestLog(tenantOf(ctx), {
      keyId: keyId || null, errorsOnly: query.get('status') === 'errors', cursor: query.get('cursor'),
    });
    return NextResponse.json(page, { headers: noStore });
  } catch (err) {
    return toErrorResponse(err);
  }
}
