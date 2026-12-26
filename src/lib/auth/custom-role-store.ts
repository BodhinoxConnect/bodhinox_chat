/**
 * Saving custom roles (v3.2-a): list, create, edit and delete. Giving one to a member is set_member_role in
 * src/lib/repositories/memberships.ts. Both lock the workspace row first, so two changes at once run one after the other
 * and account_memberships.role is always the standing role of the role the member has.
 */
import { z } from 'zod';
import { getAuthPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { clearLeadMarks } from '@/lib/teams/teams';
import {
  AREA_LEVELS, CUSTOM_BASE_ROLES, customRoleOf, levelFor, permissionsAboveLevel, standingRole,
  type AreaLevel, type CustomBaseRole, type CustomRole,
} from './custom-roles';
import { AuthError, ForbiddenError } from './errors';
import { PERMISSIONS, type FeaturePermission } from './permissions';
import { currentRequestIp, setAuditIp } from './request-ip';
import { hasMinRole, type AccountRole } from './roles';
import { AREAS, type Area } from './route-areas';
import { forgetCachedSessions } from './session-cache';

export const CUSTOM_ROLE_LIMIT = 20;

const fields = {
  name: z.string().trim().min(1).max(60).regex(/^\P{Cc}+$/u),
  /** An area that is left out is one rank below the base role. */
  access: z.partialRecord(z.enum(AREAS), z.enum(AREA_LEVELS)).default({}),
  /** Features taken away on top of what the levels already close. */
  restricted: z.array(z.enum(PERMISSIONS as [FeaturePermission, ...FeaturePermission[]])).max(PERMISSIONS.length).default([]),
};
export const newRoleSchema = z.strictObject({ ...fields, base_role: z.enum(CUSTOM_BASE_ROLES) });
/** The base role is fixed: a body that names one is refused. expected_updated_at: the role's updated_at when it was opened. */
export const roleEditSchema = z.strictObject({ ...fields, expected_updated_at: z.string().max(40).optional() });
type RoleEdit = z.infer<typeof roleEditSchema>;

export interface RoleView {
  id: string;
  name: string;
  base_role: CustomBaseRole;
  /** The level of every area. */
  access: Record<Area, AreaLevel>;
  /** Features taken away by hand; what the levels close is not repeated here. */
  restricted: FeaturePermission[];
  members: number;
  /** The last edit, to the microsecond. */
  updated_at: string;
  /** False for an admin looking at a role based on admin. */
  can_edit: boolean;
}
interface RoleRow {
  custom_role_id: string; custom_role_name: string; custom_base_role: string; custom_access: unknown; custom_restricted: string[];
  members: number; updated_at: string;
}

/** Only the owner manages a role based on admin, and the members who have one. */
export const managesBaseRole = (actor: AccountRole, base: CustomBaseRole): boolean =>
  actor === 'owner' || (actor === 'admin' && base !== 'admin');

function view(row: RoleRow, actor: AccountRole): RoleView {
  const role = customRoleOf(row)!;
  const closed = permissionsAboveLevel(role);
  return {
    id: role.id, name: role.name, base_role: role.baseRole,
    access: Object.fromEntries(AREAS.map((area) => [area, levelFor(role, area) ?? 'none'])) as RoleView['access'],
    restricted: PERMISSIONS.filter((permission) => role.restricted.includes(permission) && !closed.includes(permission)),
    members: row.members, updated_at: row.updated_at, can_edit: managesBaseRole(actor, role.baseRole),
  };
}
const readRoles = (tx: TenantTransaction, accountId: string, id: string | null = null) => tx.$queryRaw<RoleRow[]>`
  SELECT r.id::text AS custom_role_id, r.name AS custom_role_name, r.base_role AS custom_base_role, r.access AS custom_access,
    r.restricted_permissions AS custom_restricted, to_char(r.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
    (SELECT count(*)::int FROM account_memberships m WHERE m.account_id=r.account_id AND m.custom_role_id=r.id) AS members
  FROM account_roles r WHERE r.account_id=${accountId}::uuid AND (${id}::uuid IS NULL OR r.id=${id}::uuid)
  ORDER BY lower(r.name), r.id`;

/** Admins and owners; the route checked it. */
export async function listRoles(tenant: TenantContext & { role: AccountRole }): Promise<RoleView[]> {
  return (await withTenant(tenant, (tx) => readRoles(tx, tenant.accountId))).map((row) => view(row, tenant.role));
}

type Acting = { accountId: string; userId: string };
/** One change at a time in a workspace, by an owner or full admin as they are now; then every cached session is read again. */
async function manage<T>(acting: Acting, change: (tx: TenantTransaction, actor: AccountRole) => Promise<T>): Promise<T> {
  const ip = await currentRequestIp();
  const result = await getAuthPrisma().$transaction(async (tx) => {
    await setAuditIp(tx, ip);
    await tx.$queryRaw`SELECT id FROM accounts WHERE id=${acting.accountId}::uuid FOR UPDATE`;
    const [actor] = await tx.$queryRaw<{ role: AccountRole; custom: boolean }[]>`SELECT role::text AS role, custom_role_id IS NOT NULL AS custom
      FROM account_memberships WHERE account_id=${acting.accountId}::uuid AND user_id=${acting.userId}::uuid FOR UPDATE`;
    if (!actor || actor.custom || !hasMinRole(actor.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
    return change(tx, actor.role);
  });
  forgetCachedSessions({ accountId: acting.accountId });
  return result;
}
/** The role to change, if this person may. */
async function editable(tx: TenantTransaction, acting: Acting, actor: AccountRole, id: string): Promise<RoleRow & { base: CustomBaseRole }> {
  const [row] = await readRoles(tx, acting.accountId, id);
  if (!row) throw new AuthError('Role not found', 404, 'role_not_found');
  const { baseRole: base } = customRoleOf(row)!;
  assertManages(actor, base);
  return { ...row, base };
}
function assertManages(actor: AccountRole, base: CustomBaseRole): void {
  if (!managesBaseRole(actor, base)) throw new AuthError('Only the owner manages a role based on admin', 403, 'owner_only');
}
async function assertNameFree(tx: TenantTransaction, accountId: string, name: string, except: string | null = null): Promise<void> {
  const taken = await tx.$queryRaw<unknown[]>`SELECT 1 FROM account_roles
    WHERE account_id=${accountId}::uuid AND lower(btrim(name))=lower(btrim(${name})) AND id IS DISTINCT FROM ${except}::uuid`;
  if (taken.length) throw new AuthError('Another role has this name', 409, 'name_taken');
}
/** What is stored: no level above the base role, and every feature above its area's level on the role's own list. */
function toStore(baseRole: CustomBaseRole, { access, restricted }: RoleEdit): Pick<CustomRole, 'baseRole' | 'access' | 'restricted'> {
  if (Object.values(access).some((level) => level !== 'none' && !hasMinRole(baseRole, level)))
    throw new AuthError('A level cannot be above the base role', 400, 'level_above_base');
  // The chat list shows the contact of each chat.
  if (levelFor({ baseRole, access }, 'chats') && !levelFor({ baseRole, access }, 'contacts'))
    throw new AuthError('Chats need at least View on contacts', 400, 'chats_need_contacts');
  const closed = permissionsAboveLevel({ baseRole, access });
  return { baseRole, access, restricted: PERMISSIONS.filter((permission) => restricted.includes(permission) || closed.includes(permission)) };
}
const audit = (tx: TenantTransaction, acting: Acting, action: string, id: string, metadata: object) => tx.$executeRaw`
  INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
  VALUES(${acting.accountId}::uuid,${acting.userId}::uuid,${action},${id},${JSON.stringify(metadata)}::jsonb)`;

export async function createRole(acting: Acting, input: z.infer<typeof newRoleSchema>): Promise<RoleView> {
  return manage(acting, async (tx, actor) => {
    assertManages(actor, input.base_role);
    const { access, restricted } = toStore(input.base_role, input);
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM account_roles WHERE account_id=${acting.accountId}::uuid`;
    if (n >= CUSTOM_ROLE_LIMIT) throw new AuthError(`A workspace can have ${CUSTOM_ROLE_LIMIT} roles`, 409, 'role_limit');
    await assertNameFree(tx, acting.accountId, input.name);
    const [{ id }] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access,restricted_permissions,created_by)
      VALUES(${acting.accountId}::uuid,${input.name},${input.base_role},${JSON.stringify(access)}::jsonb,${restricted}::text[],${acting.userId}::uuid)
      RETURNING id::text AS id`;
    await audit(tx, acting, 'role.created', id, { name: input.name, baseRole: input.base_role, access, restricted });
    return view((await readRoles(tx, acting.accountId, id))[0], actor);
  });
}

/** Replaces the name, the levels and the list; not when the role changed after this person opened it. The members who have the role get its new standing role in the same transaction. */
export async function updateRole(acting: Acting, id: string, input: RoleEdit): Promise<RoleView> {
  // A member whose standing role becomes agent must not get back a lead mark left from before.
  await clearLeadMarks(acting);
  const saved = await manage(acting, async (tx, actor) => {
    const before = await editable(tx, acting, actor, id);
    if (input.expected_updated_at !== undefined && input.expected_updated_at !== before.updated_at)
      throw new AuthError('The role was changed after it was opened', 409, 'role_changed');
    const next = toStore(before.base, input);
    await assertNameFree(tx, acting.accountId, input.name, id);
    await tx.$executeRaw`UPDATE account_roles SET name=${input.name}, access=${JSON.stringify(next.access)}::jsonb,
      restricted_permissions=${next.restricted}::text[], updated_at=now() WHERE account_id=${acting.accountId}::uuid AND id=${id}::uuid`;
    const standing = standingRole(next);
    await tx.$executeRaw`UPDATE account_memberships SET role=${standing}
      WHERE account_id=${acting.accountId}::uuid AND custom_role_id=${id}::uuid AND role<>${standing}`;
    await audit(tx, acting, 'role.updated', id, {
      name: input.name, baseRole: before.base, access: next.access, restricted: next.restricted, members: before.members,
      before: { name: before.custom_role_name, access: before.custom_access, restricted: before.custom_restricted },
    });
    return view((await readRoles(tx, acting.accountId, id))[0], actor);
  });
  // A role that no longer uses chats leads no team.
  await clearLeadMarks(acting);
  return saved;
}

export async function deleteRole(acting: Acting, id: string): Promise<void> {
  await manage(acting, async (tx, actor) => {
    const role = await editable(tx, acting, actor, id);
    if (role.members) throw new AuthError('Members still have this role', 409, 'role_in_use');
    await tx.$executeRaw`DELETE FROM account_roles WHERE account_id=${acting.accountId}::uuid AND id=${id}::uuid`;
    await audit(tx, acting, 'role.deleted', id, { name: role.custom_role_name, baseRole: role.base });
  });
}
