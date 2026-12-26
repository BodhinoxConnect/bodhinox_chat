// GET /api/account/my-access (any member, v3.2-a): what this member may do. Answers for everyone and also while
// CUSTOM_ROLES_ENABLED is off, because a member who has a custom role stays limited.
//   200 { name: string | null (null: a plain role), base_role, role, levels: { <area>: 'none' | 'viewer' | 'agent' | 'admin'
//     | 'owner' }, features: [feature], custom_roles_enabled }.
//     and, only with a custom role, time_zone (the workspace's; the inbox settings may be closed to them).
//   role is the one outside the 16 areas (own account, workspace administration). Without a custom role every level is it.
import { NextResponse } from 'next/server';

import { workspaceTimezone } from '@/lib/analytics/range';
import { accessOf, customRolesEnabled } from '@/lib/auth/custom-roles';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { listRestrictions, restrictionKeys } from '@/lib/auth/permissions';
import { withTenant } from '@/lib/db/tenant';

export async function GET() {
  try {
    const { accountId, userId, role, customRole } = await getCurrentAccount();
    const { restrictions, zone } = await withTenant({ accountId, userId, role }, async (tx) => ({
      restrictions: restrictionKeys(await listRestrictions(tx, accountId)),
      zone: customRole && { time_zone: await workspaceTimezone(tx, accountId) },
    }));
    return NextResponse.json({ ...accessOf({ role, customRole }, restrictions), ...zone, custom_roles_enabled: customRolesEnabled() },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
