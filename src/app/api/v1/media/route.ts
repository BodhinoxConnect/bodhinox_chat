// ============================================================
// POST /api/v1/media — upload a file to send (v3.2-e; scope: media:write).
//
// Body: multipart/form-data with one `file`, at most 5 MB for a picture and 16 MB for anything else. JPEG, PNG, WebP, GIF,
// PDF, DOCX, XLSX, MP4, WebM, MP3, M4A, AAC, OGG and WAV; the type is read from the file itself. A web address is not taken.
//
// Optional header Idempotency-Key: a repeat answers the same id and stores nothing; another file is 409
// idempotency_mismatch, and 409 upload_in_progress while the first upload still runs.
// 30 uploads a minute per key, and 3 uploads and downloads at once, 10 of all keys together in one process (429). It counts in the plan's storage (402 plan_limit).
//
// Response (201): { "data": { "id", "content_type", "size" } }. Send it with media_id in POST /api/v1/messages.
// Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { withApiLog } from '@/lib/api/request-log';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { API_MEDIA, parseUpload, storeUpload, takeTransfer } from '@/lib/api/v1/media';
import { fail, ok, rateLimited, toApiErrorResponse } from '@/lib/api/v1/respond';
import { idempotencyKeyOf } from '@/lib/api/v1/start-flow';
import { requireApiKey } from '@/lib/auth/api-context';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export const POST = withApiLog('/api/v1/media', async function POST(request: Request) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  let release = () => {};
  try {
    const ctx = await requireApiKey(request, 'media:write');
    const limit = await checkRateLimit(`apikey-upload:${ctx.keyId}`, RATE_LIMITS.publicApiMedia);
    if (!limit.success) throw rateLimited(limit);
    const idempotencyKey = idempotencyKeyOf(request);
    if (idempotencyKey === 'invalid') return fail('bad_request', 'Idempotency-Key must be 1-200 printable characters', 400);

    release = takeTransfer(ctx.keyId);
    const file = await parseUpload(await readBoundedBody(request, API_MEDIA.bodyBytes, API_MEDIA.bodyTimeoutMs), request.headers.get('content-type'));
    const result = await storeUpload({ accountId: ctx.accountId, keyId: ctx.keyId, idempotencyKey, file });
    if ('media' in result) return ok(result.media, 201);
    if (result.refused === 'upload_in_progress')
      return fail('upload_in_progress', 'An upload with this Idempotency-Key is still running. Try again in a moment.', 409, { 'Retry-After': '5' });
    return fail('idempotency_mismatch', 'This Idempotency-Key was already used with another file', 409);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return fail('too_large', 'Files can be at most 16 MB, pictures 5 MB', 413);
    if (err instanceof BodyTimeoutError) return fail('timeout', 'Request body took too long', 408);
    if (err instanceof PlanLimitError) return fail('plan_limit', err.message, 402);
    return toApiErrorResponse(err);
  } finally {
    release();
  }
});
