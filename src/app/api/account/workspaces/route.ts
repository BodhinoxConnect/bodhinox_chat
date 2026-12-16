// POST /api/account/workspaces { name, slug? }: creates another workspace owned by the
// caller (Phase 14) and, for a cookie session, switches the session to it.
// Signed-in users with a verified email; rate limited and capped per owner. The workspace
// starts on NEW_WORKSPACE_PLAN, or the lowest plan when unset (same rule as signup).
// slug is the optional link name (/w/<slug>): 400 invalid_slug / reserved_slug, 409 slug_taken;
// without one a name is generated.
//
// GET /api/account/workspaces?slug=<slug>: the /w/<slug> page's lookup, among the caller's own
// memberships only. 200 { workspace: { accountId, name, current } | null }; null alike for a
// link name that does not exist and one the caller is not a member of.
//
// GET /api/account/workspaces (no slug): the switcher's list, the caller's own memberships only
// (listWorkspaces): 200 { workspaces: [{ accountId, name, slug, role, current, isDemo,
// whatsappNumbers, instagramAccounts, channels: { whatsapp, instagram } }] }, current first, then
// by name, at most 50. Channel names only: no ids, tokens or phone number ids.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { assertMutation, requireSession } from '@/lib/auth/session';
import { switchTenant } from '@/lib/auth/service';
import { requestIp } from '@/lib/auth/request-ip';
import { setAccessCookie } from '@/lib/auth/cookies';
import { AccountActionError, accountActionResponse } from '@/lib/account/deletion';
import { createWorkspace, listWorkspaces, resolveWorkspaceLink } from '@/lib/account/workspaces';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const body = z.object({ name: z.string().max(500), slug: z.string().max(500).optional() }).strict();

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const params = new URL(request.url).searchParams;
    if (!params.has('slug')) return NextResponse.json({ workspaces: await listWorkspaces(session) }, { headers: NO_STORE });
    const workspace = await resolveWorkspaceLink(session, params.get('slug'));
    return NextResponse.json({ workspace }, { headers: NO_STORE });
  } catch (error) {
    return accountActionResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    const limit = await checkRateLimit(`account:createWorkspace:${session.userId}`, { limit: 5, windowMs: 60 * 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new AccountActionError('invalid_name', 400);
    const created = await createWorkspace(session, parsed.data.name, parsed.data.slug);
    const response = NextResponse.json({ ok: true, accountId: created.accountId, name: created.name, slug: created.slug }, { status: 201 });
    // A bearer client switches through /api/auth/switch itself; a cookie session moves now.
    if (!request.headers.get('authorization')) {
      const switched = await switchTenant(session, created.accountId, requestIp(request));
      setAccessCookie(response, switched.accessToken);
    }
    return response;
  } catch (error) {
    return accountActionResponse(error);
  }
}
