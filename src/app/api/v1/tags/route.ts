// GET /api/v1/tags: the workspace's tags, newest first (scope: contacts:read). Archived tags are left out.
import { Prisma } from '@prisma/client';
import { listCatalog, serializeTag, TAG_COLUMNS } from '@/lib/api/v1/catalog';
import { toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/tags', async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    return await listCatalog(ctx, request, {
      table: 'tags', columns: TAG_COLUMNS, serialize: serializeTag, filter: Prisma.sql`archived_at IS NULL`,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
