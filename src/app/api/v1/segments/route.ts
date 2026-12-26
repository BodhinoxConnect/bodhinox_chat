// GET /api/v1/segments: the workspace's saved segments, newest first (v3.2-e; scope: lists:read).
// Row: { id, name, created_at, updated_at }; the counts are in GET /api/v1/segments/{id}.
// Off (API_V1_EXTRAS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, SEGMENT_COLUMNS, serializeSegment } from '@/lib/api/v1/audience';
import { listCatalog } from '@/lib/api/v1/catalog';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/segments', async function GET(request: Request) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    return await listCatalog(ctx, request, { table: 'segments', columns: SEGMENT_COLUMNS, serialize: serializeSegment });
  } catch (err) {
    return audienceFailure(err);
  }
});
