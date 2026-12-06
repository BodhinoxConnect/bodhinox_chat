// PATCH /api/platform/team/:id (super_admin; MFA-recent, CSRF-checked, rate-limited) - { role, reason
//   (3..500) }: changes a staff member's role, audited 'staff.role_changed'. 200 { changed }.
// DELETE /api/platform/team/:id (same checks) - { reason }: removes the staff member (their console
//   access ends on their next request), audited 'staff.removed'. 200 { removed: true }.
// Both: 400 invalid / reason_required; 403 platform_forbidden (the caller lost super_admin meanwhile);
// 404 unknown_staff (also env owners, who have no row); 409 staff_self (nobody changes or removes their
// own access) / staff_last_super_admin (the last super_admin while no env owner is configured).

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { changeStaffRole, parseBody, removeStaff, staffRemoveSchema, staffRoleSchema } from '@/lib/platform/team';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const notFound = () => NextResponse.json({ error: 'unknown_staff', code: 'unknown_staff' }, { status: 404, headers: noStore });
const invalid = () => NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'team', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const input = parseBody(staffRoleSchema, await request.json().catch(() => null));
    if (!input) return invalid();
    return NextResponse.json({ changed: await changeStaffRole(admin, id.toLowerCase(), input) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'team', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const input = parseBody(staffRemoveSchema, await request.json().catch(() => null));
    if (!input) return invalid();
    await removeStaff(admin, id.toLowerCase(), input);
    return NextResponse.json({ removed: true }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
