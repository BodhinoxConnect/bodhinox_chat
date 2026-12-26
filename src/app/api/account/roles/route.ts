// Custom roles (v3.2-a), behind CUSTOM_ROLES_ENABLED (404 when off, before the session is read). Owners and full admins; a
// member with a custom role never manages roles.
// GET: 200 { roles: [role], limit, templates: [{ key: 'billing_admin', base_role, access, restricted, can_create }] } with role = { id, name, base_role: 'admin' | 'agent' | 'viewer', access: { <area>:
//   'none' | 'viewer' | 'agent' | 'admin' } (all 16 areas), restricted: [feature], members, updated_at, can_edit }.
//   A template (v3.2-b) has no name: the screen names it and sends its base_role, access and restricted to POST. can_create
//   is false where only the owner may (a template based on admin, for an admin).
// POST { name, base_role, access?, restricted? }: 201 { role }. An area left out of access is one rank below the base role.
//   Errors { error: { message, code } }: 400 invalid_input, level_above_base, chats_need_contacts; 403 forbidden, owner_only
//   (a role based on admin); 409 role_limit, name_taken. One audit row.
import { NextResponse } from 'next/server';

import { createRole, CUSTOM_ROLE_LIMIT, listRoles, managesBaseRole, newRoleSchema } from '@/lib/auth/custom-role-store';
import { customRolesEnabled, ROLE_TEMPLATES } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { authError } from '@/lib/auth/http';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404, headers });

async function admin(request: Request) {
  const session = await requireSession(request);
  if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  return session;
}

export async function GET(request: Request) {
  if (!customRolesEnabled()) return off();
  try {
    const { accountId, userId, role } = await admin(request);
    return NextResponse.json({
      roles: await listRoles({ accountId, userId, role }), limit: CUSTOM_ROLE_LIMIT,
      templates: ROLE_TEMPLATES.map((template) => ({ ...template, can_create: managesBaseRole(role, template.base_role) })),
    }, { headers });
  } catch (error) {
    return authError(error);
  }
}

export async function POST(request: Request) {
  if (!customRolesEnabled()) return off();
  try {
    const session = await admin(request);
    await assertMutation(request, session);
    const limit = await checkRateLimit(`customRoles:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const role = await createRole(session, newRoleSchema.parse(await request.json()));
    return NextResponse.json({ role }, { status: 201, headers });
  } catch (error) {
    return authError(error);
  }
}
