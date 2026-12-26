// ============================================================
// GET /api/v1/messages/{id}/media — the file of a message (v3.2-e; scope: media:read).
//
// The answer is the file itself, always as a download. 404 for an unknown or deleted message and one without a file, 410
// media_expired when WhatsApp or Instagram no longer has it, 413 too_large over 16 MB, 503 unavailable when it cannot be
// read right now. 30 downloads a minute per key, and 3 uploads and downloads at once, 10 of all keys together (429).
// Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fileResponse, loadMessageFile, takeTransfer } from '@/lib/api/v1/media';
import { fail, rateLimited, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export const GET = withApiLog('/api/v1/messages/:id/media', async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  let release = () => {};
  try {
    const ctx = await requireApiKey(request, 'media:read');
    const limit = await checkRateLimit(`apikey-download:${ctx.keyId}`, RATE_LIMITS.publicApiMedia);
    if (!limit.success) throw rateLimited(limit);
    const { id } = await params;
    release = takeTransfer(ctx.keyId);
    return fileResponse(request, await loadMessageFile(ctx.accountId, id), release);
  } catch (err) {
    release();
    return toApiErrorResponse(err);
  }
});
