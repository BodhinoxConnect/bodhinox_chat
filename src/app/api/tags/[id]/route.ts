// PATCH  /api/tags/[id] { name?, color?, category?, emoji?, description? } — change one tag (A07, 150); null or '' clears the last three. 200 { tag }.
// DELETE /api/tags/[id] — takes it off every contact; starts no flow and no webhook. 200 { status: 'deleted' }.
// Admins only (403). 400 invalid_tag, name_required, name_too_long (100); 409 name_taken (capitals do not count); 413 too_large; 429.
// Another workspace's tag is 404 not_found, and so is everything while CONTACT_TOOLS_ENABLED is off.
export const runtime = 'nodejs';

import { deleteTag, updateTag } from '@/lib/contacts/tag-manage';
import { tagBody, tagCall, tagId } from '../_lib/http';

type Context = { params: Promise<{ id: string }> };

export const PATCH = (request: Request, context: Context) => tagCall(request, 'write',
  async (caller) => ({ tag: await updateTag(caller.tenant, await tagId(context), await tagBody(request)) }));

export const DELETE = (request: Request, context: Context) => tagCall(request, 'write', async (caller) => {
  await deleteTag(caller.tenant, await tagId(context));
  return { status: 'deleted' };
});
