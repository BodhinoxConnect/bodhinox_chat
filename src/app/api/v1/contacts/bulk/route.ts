// ============================================================
// POST /api/v1/contacts/bulk — change up to 500 contacts (v3.2-e; scope: contacts:write).
//
// Body (at most 2 MB): { "contacts": [ { "id" | "phone", then any of "name", "email", "company", "custom_fields",
// "add_tags", "remove_tags" } ] }. Any other field, consent and blocks included, a repeated contact or an unusable row is a
// 400 and nothing is changed. Contacts are never created and a number never changes.
//
// Optional header Idempotency-Key: the same key and rows answer the same job; other rows are 409 idempotency_mismatch.
// 10 calls a minute per key and 5 open jobs per workspace (429).
//
// Response (202): { "data": { "job_id", "status", "total" } }. Follow it at GET /api/v1/contacts/bulk/{id}.
// Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { withApiLog } from '@/lib/api/request-log';
import { acceptBulkJob, BULK_CONTACTS, parseBulkBody } from '@/lib/api/v1/bulk-contacts';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { ApiError, fail, ok, rateLimited, toApiErrorResponse } from '@/lib/api/v1/respond';
import { idempotencyKeyOf } from '@/lib/api/v1/start-flow';
import { requireApiKey } from '@/lib/auth/api-context';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export const POST = withApiLog('/api/v1/contacts/bulk', async function POST(request: Request) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const limit = await checkRateLimit(`apikey-bulk:${ctx.keyId}`, RATE_LIMITS.publicApiBulk);
    if (!limit.success) throw rateLimited(limit);
    const idempotencyKey = idempotencyKeyOf(request);
    if (idempotencyKey === 'invalid') return fail('bad_request', 'Idempotency-Key must be 1-200 printable characters', 400);

    const items = parseBulkBody(await readBoundedBody(request, BULK_CONTACTS.bodyBytes, BULK_CONTACTS.bodyTimeoutMs));
    const result = await acceptBulkJob({ accountId: ctx.accountId, keyId: ctx.keyId, idempotencyKey, items }).catch((error: unknown) => {
      // A database message can carry the rows: it is never logged.
      throw error instanceof ApiError ? error : new Error('Bulk contact job could not be stored');
    });
    if ('job' in result) return ok(result.job, 202);
    if (result.refused === 'idempotency_mismatch')
      return fail('idempotency_mismatch', 'This Idempotency-Key was already used with other contacts', 409);
    return fail('too_many_jobs', `At most ${BULK_CONTACTS.openJobs} bulk updates can be open at once. Try again when one is done.`, 429, { 'Retry-After': '30' });
  } catch (err) {
    if (err instanceof BodyTooLargeError) return fail('too_large', 'Request body is larger than 2 MB', 413);
    if (err instanceof BodyTimeoutError) return fail('timeout', 'Request body took too long', 408);
    return toApiErrorResponse(err);
  }
});
