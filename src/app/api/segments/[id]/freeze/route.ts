// POST /api/segments/[id]/freeze — copy the people a segment matches now into a new list (lib/audience/freeze, v3.1-b).
// Agents and above; the proxy enforces Origin and CSRF. 201 { list, queued }: queued = a large segment, filled by a job.
// 404 while AUDIENCE_TOOLS_ENABLED is off, before the session is read.
import { NextResponse } from 'next/server';
import { freezeSegment } from '@/lib/audience/freeze';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { audienceToolsEnabled } from '@/lib/audience/tools-flag';
import { requireRole } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!audienceToolsEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const { id } = await params;
    if (!UUID.test(id)) return notFound();
    const limit = await checkRateLimit(`segmentFreeze:${ctx.userId}`, { limit: 10, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await freezeSegment(tenantOf(ctx), id), { status: 201, headers });
  } catch (err) {
    return audienceError(err);
  }
}
