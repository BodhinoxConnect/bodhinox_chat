// PATCH  /api/contacts/views/[id] { name?, view? } — rename the member's own view or store another one in it. 200 { view }. Refusals as in ../route.ts.
// DELETE /api/contacts/views/[id] — 200 { status: 'deleted' }.
// Another member's or workspace's view is 404 not_found, and so is everything while CONTACT_TOOLS_ENABLED is off (A07, 176).
export const runtime = 'nodejs';

import { ContactViewError, deleteContactView, updateContactView } from '@/lib/contacts/views';
import { isId } from '../../../appointments/_lib/http';
import { ownViews, viewBody } from '../_lib/http';

type Context = { params: Promise<{ id: string }> };
const ownId = async ({ params }: Context) => {
  const { id } = await params;
  if (!isId(id)) throw new ContactViewError('not_found');
  return id;
};

export const PATCH = (request: Request, context: Context) => ownViews(request, { mutation: true },
  async () => ({ id: await ownId(context), body: await viewBody(request) }),
  async (tx, caller, { id, body }) => ({ view: await updateContactView(tx, caller.accountId, caller.userId, id, body) }));

export const DELETE = (request: Request, context: Context) => ownViews(request, { mutation: true }, () => ownId(context),
  async (tx, caller, id) => {
    await deleteContactView(tx, caller.accountId, caller.userId, id);
    return { status: 'deleted' };
  });
