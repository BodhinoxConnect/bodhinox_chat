// ============================================================
// DELETE /api/v1/media/{id} — remove a file uploaded with POST /api/v1/media (v3.2-e; scope: media:write).
//
// Any key of the workspace with the scope can remove it, and its place in the plan's storage is free again.
// 404 for an unknown id, another workspace's file and every file that did not come in through this API (received files, the
// media library, attachments). 409 media_in_use while something still uses it: a message of the last 30 days, a template, a
// flow and so on (findMediaReferences). 30 deletes a minute per key, and two at once
// per workspace together with the reads of lists and segments (places.ts): each looks through all of those.
//
// Response (200): { "data": { "id", "deleted": true } }. Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { deleteUpload } from '@/lib/api/v1/media';
import { slowCall } from '@/lib/api/v1/places';
import { fail, ok, rateLimited, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export const DELETE = withApiLog('/api/v1/media/:id', async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'media:write');
    const limit = await checkRateLimit(`apikey-media-delete:${ctx.keyId}`, RATE_LIMITS.publicApiMedia);
    if (!limit.success) throw rateLimited(limit);
    const { id } = await params;
    const result = await slowCall(ctx.accountId, () => deleteUpload(ctx.accountId, id));
    if (result === 'not_found') return fail('not_found', 'Media not found', 404);
    if (result === 'in_use') return fail('media_in_use', 'A message of the last 30 days, a template or something else still uses this file', 409);
    return ok({ id, deleted: true });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
