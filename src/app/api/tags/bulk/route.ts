// Up to 100 tags at once (A07, 150). Admins only (403).
// GET  /api/tags/bulk?ids=<id>,<id> — what the delete question shows: 200 { tags: [{ id, name, contacts, used_by: [{ kind, id, name }], used_by_total }] }.
//   kind: segment, flow, automation, inbox_rule, routing_rule or sequence; at most 20 are named for each tag, the total counts all.
// POST /api/tags/bulk { ids, action: { type: 'update', color?, category? } | { type: 'delete' } } — 200 { done, failed: [{ id, name, code }] },
//   each tag in its own step; code: not_found (deleted meanwhile) or failed (ask to try again). Starts no flow and no webhook.
// An id the workspace does not have: 404 not_found, nothing changes. 400 invalid_tag or too_many (over 100); 413 too_large; 429 (10 a minute).
// 404 not_found while CONTACT_TOOLS_ENABLED is off.
export const runtime = 'nodejs';

import { bulkTags, tagUsage } from '@/lib/contacts/tag-manage';
import { inTenantOpen } from '../../appointments/_lib/http';
import { tagBody, tagCall } from '../_lib/http';

export const GET = (request: Request) => tagCall(request, 'usage', async (caller) => {
  const ids = (new URL(request.url).searchParams.get('ids') ?? '').split(',').filter(Boolean);
  return { tags: await inTenantOpen(caller, (tx) => tagUsage(tx, caller.accountId, ids)) };
});

export const POST = (request: Request) => tagCall(request, 'bulk', async (caller) => bulkTags(caller.tenant, await tagBody(request)));
