// The member's own saved views of the contact table (A07, 176), any role, for themselves only. Shapes: src/lib/contacts/views.ts.
// GET  /api/contacts/views — 200 { views: [{ id, name, view, removed }] } in the member's order. `removed` names what the view used and the
//   workspace no longer has ('segment', 'list', 'tags'); it is already left out of `view`.
// POST /api/contacts/views { name, view: { filters, sort, columns, layout } } — 201 { view }. 409 limit at 20 views.
// PUT  /api/contacts/views { ids } — the new order; ids that are not named go last. 200 { views }; an id that is not the member's: 404, nothing changes.
// 400 name_required, name_too_long (60) or invalid_view (also for search text and unknown keys); 413 too_large; 429.
// 404 not_found while CONTACT_TOOLS_ENABLED is off.
export const runtime = 'nodejs';

import { createContactView, listContactViews, reorderContactViews } from '@/lib/contacts/views';
import { ownViews, viewBody } from './_lib/http';

export const GET = (request: Request) => ownViews(request, { mutation: false }, async () => null,
  async (tx, caller) => ({ views: await listContactViews(tx, caller.accountId, caller.userId) }));

export const POST = (request: Request) => ownViews(request, { mutation: true, status: 201 }, () => viewBody(request),
  async (tx, caller, body) => ({ view: await createContactView(tx, caller.accountId, caller.userId, body) }));

export const PUT = (request: Request) => ownViews(request, { mutation: true }, () => viewBody(request),
  async (tx, caller, body) => ({ views: await reorderContactViews(tx, caller.accountId, caller.userId, body) }));
