// One custom role (v3.2-a), behind CUSTOM_ROLES_ENABLED (404 when off, before the session is read). Owners and full admins.
// PUT { name, access?, restricted?, expected_updated_at? }: 200 { role } (as in ../route.ts). Everything is replaced; the base
//   role is fixed, so a body with base_role is invalid. The members who have the role follow on their next request. With
//   expected_updated_at (the role's updated_at when it was opened) a role changed since then is 409 role_changed.
// DELETE: 200 { deleted: true }.
//   Errors { error: { message, code } }: the ones of POST ../, 404 role_not_found (another workspace's role included), 409
//   role_in_use (DELETE, while a member has it). One audit row.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { deleteRole, roleEditSchema, updateRole } from '@/lib/auth/custom-role-store';
import { customRolesEnabled } from '@/lib/auth/custom-roles';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession, type AuthContext } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
type Params = { params: Promise<{ id: string }> };

async function change(request: Request, { params }: Params, work: (session: AuthContext, id: string) => Promise<object>) {
  if (!customRolesEnabled())
    return NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
    await assertMutation(request, session);
    const limit = await checkRateLimit(`customRoles:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) throw new AuthError('Role not found', 404, 'role_not_found');
    return NextResponse.json(await work(session, id.toLowerCase()), { headers });
  } catch (error) {
    return authError(error);
  }
}

export const PUT = (request: Request, context: Params) => change(request, context, async (session, id) =>
  ({ role: await updateRole(session, id, roleEditSchema.parse(await request.json())) }));

export const DELETE = (request: Request, context: Params) => change(request, context, async (session, id) => {
  await deleteRole(session, id);
  return { deleted: true };
});
