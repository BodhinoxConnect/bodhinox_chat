// Platform staff (the console's Team page). Server only. The rules that must
// hold under concurrency (one active row per email, no change to your own row,
// reason, audit) are in the crm_platform_staff_* definers; this file parses
// bodies and keeps PLATFORM_ADMIN_EMAILS owners out of the table (they are
// listed read-only and cannot be added, changed or removed here). A role change or
// removal passes, from the server's PLATFORM_ADMIN_EMAILS only, whether the actor is
// an env owner and whether any env owner exists: under the staff lock the database
// re-checks that a non-owner actor is still an active super_admin (403
// platform_forbidden) and refuses to demote or remove the last super_admin when there
// is no env owner (409 staff_last_super_admin).

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { platformAdminEmails } from '@/lib/billing/prices';
import type { PlatformAdmin, PlatformStaffRow } from '@/types/platform';
import { platformStaffAdd, platformStaffList, platformStaffRemove, platformStaffSetRole, type StaffActor } from './db';
import { PLATFORM_ROLES } from './permissions';

const reason = z.string().trim().min(3).max(500);

/** POST /api/platform/team body. Unknown keys are refused. */
export const staffAddSchema = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  role: z.enum(PLATFORM_ROLES),
  reason,
});
/** PATCH /api/platform/team/:id body. */
export const staffRoleSchema = z.strictObject({ role: z.enum(PLATFORM_ROLES), reason });
/** DELETE /api/platform/team/:id body. */
export const staffRemoveSchema = z.strictObject({ reason });

/** The parsed body, or null when it is not exactly the expected shape. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T | null {
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export async function listStaff(): Promise<PlatformStaffRow[]> {
  return platformStaffList([...platformAdminEmails()]);
}

export async function addStaff(admin: PlatformAdmin, input: z.infer<typeof staffAddSchema>): Promise<string> {
  if (platformAdminEmails().has(input.email)) throw new AuthError('This email is a permanent owner', 409, 'staff_is_owner');
  return platformStaffAdd({ adminEmail: admin.email, ...input });
}

/** Never from the request: the verified session email against the server's owner list. */
function actor(admin: PlatformAdmin): StaffActor {
  const owners = platformAdminEmails();
  return { adminEmail: admin.email, actorIsOwner: owners.has(admin.email.trim().toLowerCase()), envOwner: owners.size > 0 };
}

export async function changeStaffRole(admin: PlatformAdmin, id: string, input: z.infer<typeof staffRoleSchema>): Promise<boolean> {
  return platformStaffSetRole({ ...actor(admin), id, ...input });
}

export async function removeStaff(admin: PlatformAdmin, id: string, input: z.infer<typeof staffRemoveSchema>): Promise<void> {
  await platformStaffRemove({ ...actor(admin), id, reason: input.reason });
}
