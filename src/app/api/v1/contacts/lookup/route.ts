// POST /api/v1/contacts/lookup: find a contact by exact phone number (scope: contacts:read). Body { "phone": "+14155550123" }.
// A POST so the number never sits in a URL or an access log. It never creates a contact.
import { CONTACT_PHONE_ERROR, findContactIdByPhone, getContactById } from '@/lib/api/v1/contacts';
import { readContactCustomFields } from '@/lib/api/v1/custom-fields';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';

export const POST = withApiLog('/api/v1/contacts/lookup', async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:read');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const phone = typeof body?.phone === 'string' ? body.phone.trim() : '';
    if (!phone) return fail('bad_request', "'phone' is required", 400);
    const id = await findContactIdByPhone(ctx.db, ctx.accountId, phone);
    if (id === 'invalid') return fail('bad_request', CONTACT_PHONE_ERROR, 400);
    if (!id) return fail('not_found', 'Contact not found', 404);
    const contact = await getContactById(ctx.db, ctx.accountId, id);
    // It was there a moment ago: a failed read, never "not found", which tools answer by creating one.
    if (!contact) throw new Error('Contact lookup failed');
    return ok({ ...contact, custom_fields: await readContactCustomFields(ctx.db, ctx.accountId, contact.id) });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
