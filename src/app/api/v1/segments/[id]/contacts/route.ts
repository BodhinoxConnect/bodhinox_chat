// GET /api/v1/segments/{id}/contacts: who matches the segment now, newest first (v3.2-e; scopes: lists:read and contacts:read).
// Pages and contacts are those of GET /api/v1/contacts. Errors and the limit of 60 a minute: see GET /api/v1/segments/{id}.
// Off (API_V1_EXTRAS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, limitSegmentReads, requireContactsRead, segmentContactPage } from '@/lib/api/v1/audience';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail, okList } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/segments/:id/contacts', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    requireContactsRead(ctx);
    await limitSegmentReads(ctx);
    const { contacts, nextCursor } = await segmentContactPage(ctx, request, (await params).id);
    return okList(contacts, nextCursor);
  } catch (err) {
    return audienceFailure(err);
  }
});
