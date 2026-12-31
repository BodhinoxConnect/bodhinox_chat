// ============================================================
// GET  /api/v1/lists/{id}/contacts — a list's contacts, newest contact first (v3.2-e; scopes: lists:read and contacts:read).
//      Pages and contacts are those of GET /api/v1/contacts.
// POST /api/v1/lists/{id}/contacts — add and remove contacts (scope: lists:write).
//      Body: { "add"?: [contact ids], "remove"?: [contact ids] }, at most 1,000 together.
//      200 { "data": { "added", "removed", "not_found": [ids that are no contacts of this workspace] } }. A repeat changes
//      nothing, so an Idempotency-Key is not needed.
//
// 404 for another workspace's list; 409 list_not_ready while a segment is being copied into it, or when that failed.
// Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { withApiLog } from '@/lib/api/request-log';
import { audienceFailure, changeList, LIST_CHANGE_BODY, listContactPage, parseListChange, requireContactsRead } from '@/lib/api/v1/audience';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail, ok, okList } from '@/lib/api/v1/respond';
import { idempotencyKeyOf } from '@/lib/api/v1/start-flow';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/lists/:id/contacts', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:read');
    requireContactsRead(ctx);
    const { contacts, nextCursor } = await listContactPage(ctx, request, (await params).id);
    return okList(contacts, nextCursor);
  } catch (err) {
    return audienceFailure(err);
  }
});

export const POST = withApiLog('/api/v1/lists/:id/contacts', async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'lists:write');
    if (idempotencyKeyOf(request) === 'invalid') return fail('bad_request', 'Idempotency-Key must be 1-200 printable characters', 400);
    const change = parseListChange(await readBoundedBody(request, LIST_CHANGE_BODY.bytes, LIST_CHANGE_BODY.timeoutMs));
    return ok(await changeList(ctx, (await params).id, change));
  } catch (err) {
    if (err instanceof BodyTooLargeError) return fail('too_large', 'Request body is larger than 100 KB', 413);
    if (err instanceof BodyTimeoutError) return fail('timeout', 'Request body took too long', 408);
    return audienceFailure(err);
  }
});
