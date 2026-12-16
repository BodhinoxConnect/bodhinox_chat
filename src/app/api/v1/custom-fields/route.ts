// GET /api/v1/custom-fields: the workspace's contact custom fields, newest first (scope: contacts:read).
import { CUSTOM_FIELD_COLUMNS, listCatalog, serializeCustomField } from '@/lib/api/v1/catalog';
import { toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    return await listCatalog(ctx, request, { table: 'custom_fields', columns: CUSTOM_FIELD_COLUMNS, serialize: serializeCustomField });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
