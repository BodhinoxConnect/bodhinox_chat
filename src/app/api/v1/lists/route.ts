// GET /api/v1/lists: the workspace's contact lists, newest first (v3.2-e; scope: lists:read).
// Row: { id, name, status: ready | copying | failed, contact_count, created_at, updated_at }.
// Off (API_V1_EXTRAS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, LIST_COLUMNS, serializeList } from '@/lib/api/v1/audience';
import { listCatalog } from '@/lib/api/v1/catalog';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/lists', async function GET(request: Request) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    return await listCatalog(ctx, request, { table: 'contact_lists', columns: LIST_COLUMNS, serialize: serializeList });
  } catch (err) {
    return audienceFailure(err);
  }
});
