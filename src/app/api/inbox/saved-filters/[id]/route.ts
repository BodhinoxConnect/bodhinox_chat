// PATCH  /api/inbox/saved-filters/:id — rename, replace filters or move { name?, filters?, position? }.
//   200 { saved_filter }; 400 invalid; 404 not the caller's view.
// DELETE /api/inbox/saved-filters/:id — 200 { ok: true }; 404 not the caller's view.
// Only the member who saved a view can change it; another member's id is a 404.
// A03 (INBOX_FIND_TOOLS_ENABLED): PATCH also takes shared, folder (null = none) and is_default. A shared view of another
//   member: 403 view_forbidden, but admins may rename, change and delete it (not make it private or move it). The team
//   default is set, changed and deleted by owners and admins only, never by a custom role: 403 default_forbidden. Also
//   400 default_not_shared, phone_search, folder_invalid, invalid_request; 403 share_forbidden; 409 shared_limit.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import {
  deleteSavedFilter,
  inboxPreferenceErrorResponse,
  parseSavedFilterPatch,
  PREFERENCE_WRITE_LIMIT,
  updateSavedFilter,
} from '@/lib/inbox/saved-filters-store';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inbox:saved-filters:${ctx.userId}`, PREFERENCE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const patch = parseSavedFilterPatch(await request.json().catch(() => null));
    return NextResponse.json({ saved_filter: await updateSavedFilter({ ...tenantOf(ctx), customRole: ctx.customRole }, id, patch) });
  } catch (error) {
    return inboxPreferenceErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inbox:saved-filters:${ctx.userId}`, PREFERENCE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    await deleteSavedFilter({ ...tenantOf(ctx), customRole: ctx.customRole }, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return inboxPreferenceErrorResponse(error);
  }
}
