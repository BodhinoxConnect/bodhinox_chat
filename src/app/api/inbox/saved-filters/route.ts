// GET  /api/inbox/saved-filters — the caller's own saved inbox views (any member).
//   200 { saved_filters: SavedFilter[] }
// POST /api/inbox/saved-filters — save a view { name, filters }.
//   201 { saved_filter }; 400 invalid; 409 at the per-member cap.
// Views are private to the member who saved them, unless they share one (A03, INBOX_FIND_TOOLS_ENABLED). While it is on:
//   GET also lists the team's shared views after the member's own, each view with shared, folder, is_default, mine and
//   can_edit, and answers can_share and can_set_default. A shared view for a channel the caller may not use is left out.
//   POST also takes shared (agents and above) and folder. 400 phone_search, folder_invalid, invalid_request;
//   403 share_forbidden; 409 shared_limit (50 shared views in a workspace).

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import {
  createSavedFilter,
  inboxPreferenceErrorResponse,
  listSavedFilters,
  parseSavedFilterCreate,
  PREFERENCE_WRITE_LIMIT,
  viewRights,
} from '@/lib/inbox/saved-filters-store';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const me = { ...tenantOf(ctx), customRole: ctx.customRole };
    return NextResponse.json({ saved_filters: await listSavedFilters(me), ...viewRights(me) });
  } catch (error) {
    return inboxPreferenceErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inbox:saved-filters:${ctx.userId}`, PREFERENCE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseSavedFilterCreate(await request.json().catch(() => null));
    return NextResponse.json({ saved_filter: await createSavedFilter({ ...tenantOf(ctx), customRole: ctx.customRole }, input) }, { status: 201 });
  } catch (error) {
    return inboxPreferenceErrorResponse(error);
  }
}
