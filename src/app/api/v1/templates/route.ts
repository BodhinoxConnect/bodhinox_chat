// GET /api/v1/templates: the workspace's message templates, newest first (scope: templates:read). Optional ?status=,
// for example APPROVED. Name, language, category and status only: never the text, buttons or Meta's ids.
import { Prisma } from '@prisma/client';
import { listCatalog, parseTemplateStatus, serializeTemplate, TEMPLATE_COLUMNS } from '@/lib/api/v1/catalog';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/templates', async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'templates:read');
    const raw = new URL(request.url).searchParams.get('status');
    const status = raw === null ? null : parseTemplateStatus(raw);
    if (raw !== null && !status) return fail('bad_request', "'status' must be a template status, for example APPROVED", 400);
    return await listCatalog(ctx, request, {
      table: 'message_templates', columns: TEMPLATE_COLUMNS, serialize: serializeTemplate,
      filter: status ? Prisma.sql`status=${status}` : undefined,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
