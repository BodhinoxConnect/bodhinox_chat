// GET /api/v1/lists: the workspace's contact lists, newest first (v3.2-e; scope: lists:read).
// Row: { id, name, status: ready | copying | failed, contact_count, created_at, updated_at }.
// Off (API_V1_EXTRAS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, listsPage } from '@/lib/api/v1/audience';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/lists', async function GET(request: Request) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    return await listsPage(ctx, request);
  } catch (err) {
    return audienceFailure(err);
  }
});
