// GET /api/v1/segments/{id}: one segment with its size now (v3.2-e; scope: lists:read).
// { id, name, created_at, updated_at, total, sendable }; `sendable` leaves out contacts who opted out or are blocked.
// 404 for another workspace's segment, 409 segment_unusable or list_not_ready when its filter cannot be used now, 503 timeout
// when counting takes over 10 seconds. 60 calls a minute per key, together with its contacts (429).
// Off (API_V1_EXTRAS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, limitSegmentReads, readSegment } from '@/lib/api/v1/audience';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail, ok } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/segments/:id', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    await limitSegmentReads(ctx);
    return ok(await readSegment(ctx, (await params).id));
  } catch (err) {
    return audienceFailure(err);
  }
});
