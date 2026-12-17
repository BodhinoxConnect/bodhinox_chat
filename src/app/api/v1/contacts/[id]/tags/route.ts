// POST   /api/v1/contacts/{id}/tags: add the named tags and keep the rest; a missing tag is created.
// DELETE /api/v1/contacts/{id}/tags: remove the named tags; a name the contact does not carry is ignored.
// Scope: contacts:write. Body for both: { "tags": ["VIP", "Lead"] }, 1 to 50 names. Both answer the contact.
// Another workspace's contact is a 404 and nothing is written.
import { addContactTagsByName, ContactError, getContactById, parseTagNames, removeContactTagsByName, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey, type ApiKeyContext } from '@/lib/auth/api-context';

type Params = { params: Promise<{ id: string }> };

async function changeTags(request: Request, { params }: Params, change: (ctx: ApiKeyContext, contactId: string, names: string[]) => Promise<void>) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const names = parseTagNames(body?.tags);
    if (!names) return fail('bad_request', "'tags' must be an array of 1 to 50 tag names, each at most 100 characters", 400);
    if (!(await getContactById(ctx.db, ctx.accountId, id))) return fail('not_found', 'Contact not found', 404);
    await change(ctx, id, names);
    return ok(await getContactById(ctx.db, ctx.accountId, id));
  } catch (err) {
    if (err instanceof ContactError) return fail(err.status === 404 ? 'not_found' : 'internal', err.message, err.status);
    return toApiErrorResponse(err);
  }
}

export const POST = withApiLog('/api/v1/contacts/:id/tags', async function POST(request: Request, context: Params) {
  return changeTags(request, context, async (ctx, id, names) =>
    addContactTagsByName(ctx.db, ctx.accountId, await resolveAuditUserId(ctx.db, ctx.accountId), id, names));
});

export const DELETE = withApiLog('/api/v1/contacts/:id/tags', async function DELETE(request: Request, context: Params) {
  return changeTags(request, context, (ctx, id, names) => removeContactTagsByName(ctx.db, ctx.accountId, id, names));
});
