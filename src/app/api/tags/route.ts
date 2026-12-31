// GET /api/tags — the tag page (A07, 150): every tag of the workspace, whoever made it, by name, with its number of contacts. Any role.
// 200 { tags: [{ id, name, color, category, emoji, description, ai_may_remove, ai_remove_when, created_at, archived_at, contacts }] }.
// 404 not_found while CONTACT_TOOLS_ENABLED is off.
export const runtime = 'nodejs';

import { listManagedTags } from '@/lib/contacts/tag-manage';
import { inTenantOpen } from '../appointments/_lib/http';
import { tagCall } from './_lib/http';

export const GET = (request: Request) => tagCall(request, 'list',
  async (caller) => ({ tags: await inTenantOpen(caller, (tx) => listManagedTags(tx, caller.accountId)) }));
