// GET /api/platform/team (super_admin only) - 200 { staff }: the env-listed owners (read-only, id
//   null) and active platform staff: email, role, added by, added on, whether the person has an
//   account and a verified two-step factor.
// POST /api/platform/team (super_admin; MFA-recent, CSRF-checked, rate-limited) - { email, role
//   ('super_admin' | 'billing' | 'support'), reason (3..500) }. Audited 'staff.added'. The email
//   need not have an account yet: access starts once that person signs up, verifies the email and
//   sets up two-step verification. 201 { id }; 400 invalid / reason_required; 409 staff_exists,
//   staff_self, staff_is_owner (a PLATFORM_ADMIN_EMAILS owner).

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { addStaff, listStaff, parseBody, staffAddSchema } from '@/lib/platform/team';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'team' });
    return NextResponse.json({ staff: await listStaff() }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'team', mutation: true });
    const input = parseBody(staffAddSchema, await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json({ id: await addStaff(admin, input) }, { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
