/**
 * Custom roles (v3.2-a): a base role (admin, agent or viewer) minus what the workspace took away. For each area
 * (route-areas.ts) the role has a level; it is never above the base role. session.ts turns the level of a request's area
 * into the `role` of that request, so requireRole, row-level rules, chat visibility and phone masking follow.
 *
 * The member's own row (account_memberships.role) holds the STANDING role: agent when chats is agent or higher, else
 * viewer. Jobs, SQL and older code read that one, so they never give more than a plain agent or viewer has
 * (older code, after a rollback, can still open areas the role had closed).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { effectivePermission, FEATURE_PERMISSIONS, isFeaturePermission, PERMISSIONS, requirePermission, roleAllows, visiblePermissions, type FeaturePermission } from './permissions';
import { ForbiddenError } from './errors';
import { hasMinRole, isAccountRole, type AccountRole } from './roles';
import { AREAS, isArea, tableArea, type Area, type RouteArea } from './route-areas';
import { noteMaskedCustomMember } from './session-cache';

type Env = Record<string, string | undefined>;

/**
 * Exactly `true`, web and worker, off by default. Off: custom roles cannot be made, changed or given (the role routes
 * answer 404). Members who already have one stay limited, so turning it off never gives access back.
 */
export function customRolesEnabled(env: Env = process.env): boolean {
  return env.CUSTOM_ROLES_ENABLED === 'true';
}

export const CUSTOM_BASE_ROLES = ['admin', 'agent', 'viewer'] as const;
export type CustomBaseRole = (typeof CUSTOM_BASE_ROLES)[number];
/** No access, View, Use, Manage. */
export const AREA_LEVELS = ['none', 'viewer', 'agent', 'admin'] as const;
export type AreaLevel = (typeof AREA_LEVELS)[number];

export interface CustomRole {
  id: string;
  name: string;
  baseRole: CustomBaseRole;
  /** An area that is not here is one rank below the base role. */
  access: Partial<Record<Area, AreaLevel>>;
  /** Features taken away from this role, on top of the workspace's restrictions for the base role. */
  restricted: readonly string[];
}

/** Ready-made roles (v3.2-b). A template is only a filled-in form: creating it makes an ordinary custom role. */
export const ROLE_TEMPLATES = [
  /** Plan, usage, invoices and billing details; no chats, contacts, campaigns or anything else. */
  { key: 'billing_admin', base_role: 'admin', restricted: [],
    access: { ...Object.fromEntries(AREAS.map((area) => [area, 'none'])), billing: 'admin' } as Record<Area, AreaLevel> },
] as const satisfies readonly { key: string; base_role: CustomBaseRole; access: Record<Area, AreaLevel>; restricted: readonly FeaturePermission[] }[];

/** The area whose level decides each feature. */
export const PERMISSION_AREAS: Readonly<Record<FeaturePermission, Area>> = {
  'campaigns.send': 'campaigns',
  'contacts.export': 'contacts',
  'flows.publish': 'automation',
  'flows.replay': 'automation',
  'automations.publish': 'automation',
  'templates.submit': 'templates',
  'settings.billing': 'billing',
  'appointments.manage': 'appointments',
  'appointments.settings': 'appointments',
  'integrations.meetings': 'appointments',
  'commerce.inventory': 'shop',
  'commerce.refunds': 'shop',
  'commerce.record_payments': 'shop',
  'commerce.checkout': 'shop',
  'commerce.shipments': 'shop',
  // Suggested replies, summaries and lead scores are used in the chat.
  'ai.assist': 'chats',
  'ai.assess': 'chats',
  'ai.insights': 'ai',
  'ai.knowledge': 'ai',
  'ai.settings': 'ai',
  'calls.use': 'calls',
  'calls.settings': 'calls',
};

export function isCustomBaseRole(value: unknown): value is CustomBaseRole {
  return typeof value === 'string' && (CUSTOM_BASE_ROLES as readonly string[]).includes(value);
}
export function isAreaLevel(value: unknown): value is AreaLevel {
  return typeof value === 'string' && (AREA_LEVELS as readonly string[]).includes(value);
}

const lower = (a: AccountRole, b: AccountRole): AccountRole => (hasMinRole(a, b) ? b : a);

/** What the role may do in an area; null = no access. */
export function levelFor(custom: Pick<CustomRole, 'baseRole' | 'access'>, area: Area): CustomBaseRole | null {
  const level = Object.hasOwn(custom.access, area) ? custom.access[area] : undefined;
  if (level === undefined) return custom.baseRole === 'admin' ? 'agent' : 'viewer';
  if (level === 'none' || !isAreaLevel(level)) return null;
  return lower(level, custom.baseRole) as CustomBaseRole;
}

/** The role stored on the member's own row (account_memberships.role). Store it whenever the role is given or edited. */
export function standingRole(custom: Pick<CustomRole, 'baseRole' | 'access'>): 'agent' | 'viewer' {
  const chats = levelFor(custom, 'chats');
  return chats && hasMinRole(chats, 'agent') ? 'agent' : 'viewer';
}

/** The features above the role's level in their area. Saving a role adds them to restricted_permissions. */
export function permissionsAboveLevel(custom: Pick<CustomRole, 'baseRole' | 'access'>): FeaturePermission[] {
  return PERMISSIONS.filter((permission) => {
    const level = levelFor(custom, PERMISSION_AREAS[permission]);
    return !level || !roleAllows(level, permission);
  });
}

export interface RoleHolder { role: AccountRole; customRole?: CustomRole }

/**
 * The member's role in one area; null = no access. For a member without a custom role: their role. Use it where one route
 * answers for several areas (`role` is only the level of the request's own area).
 */
export function areaRole(member: RoleHolder, area: RouteArea): AccountRole | null {
  const { customRole } = member;
  if (!customRole) return member.role;
  return isArea(area) ? levelFor(customRole, area) : standingRole(customRole);
}

/**
 * 403 unless the member's role in `area` is at least `min`. For a route that also gives data of another area than its own
 * (chat text in an AI page). Without a custom role: a check of the member's own role.
 */
export function requireAreaRole(member: RoleHolder, area: Area, min: AccountRole): void {
  const role = areaRole(member, area);
  if (!role || !hasMinRole(role, min)) throw new ForbiddenError('Your role has no access to this part of the workspace');
}

/**
 * 403 when the member's custom role may not use the feature (v3.2-b). For a route that asked only for a level until then: a
 * member without a custom role is not asked for the feature, as before.
 */
export async function requireCustomFeature(member: RoleHolder & { accountId: string; userId: string }, permission: FeaturePermission): Promise<void> {
  if (member.customRole) await requirePermission({ accountId: member.accountId, userId: member.userId, role: member.role }, permission);
}

/** A custom member sees masked numbers when masked by hand, or without access to contacts (no area may list the numbers then). */
export const customPhoneMask = (custom: CustomRole | undefined, masked: boolean | undefined): boolean =>
  !!custom && (masked === true || !levelFor(custom, 'contacts'));

/** The member's role for a table of /api/crm or /api/events; null = no access, also for a table without an area. */
export function tableRole(member: RoleHolder, table: string): AccountRole | null {
  const area = tableArea(table);
  return member.customRole ? area && areaRole(member, area) : member.role;
}

export interface CustomRoleRow {
  custom_role_id?: string | null;
  custom_role_name?: string | null;
  custom_base_role?: string | null;
  custom_access?: unknown;
  custom_restricted?: string[] | null;
}

/** From a membership read with its role joined. A role that cannot be read gives nothing in every area. */
export function customRoleOf(row: CustomRoleRow): CustomRole | undefined {
  if (!row.custom_role_id) return undefined;
  const access = row.custom_access;
  if (!isCustomBaseRole(row.custom_base_role) || !access || typeof access !== 'object' || Array.isArray(access))
    return { id: row.custom_role_id, name: row.custom_role_name ?? '', baseRole: 'viewer', restricted: PERMISSIONS,
      access: Object.fromEntries(AREAS.map((area) => [area, 'none'])) };
  return {
    id: row.custom_role_id, name: row.custom_role_name ?? '', baseRole: row.custom_base_role, restricted: row.custom_restricted ?? [],
    access: Object.fromEntries(Object.entries(access).filter(([area]) => isArea(area)).map(([area, level]) => [area, isAreaLevel(level) ? level : 'none'])),
  };
}

/**
 * The current role of a member in an area, for jobs and other code that checks a stored user again. Null: no longer a
 * member, or no access. Inside the caller's tenant transaction.
 */
export async function memberAreaRole(tx: TenantTransaction, accountId: string, userId: string, area: Area): Promise<AccountRole | null> {
  const [row] = await tx.$queryRaw<(CustomRoleRow & { role: string; mask_phone_numbers?: boolean })[]>`
    SELECT m.role, m.mask_phone_numbers, m.custom_role_id::text AS custom_role_id, r.name AS custom_role_name,
      r.base_role AS custom_base_role, r.access AS custom_access, r.restricted_permissions AS custom_restricted
    FROM account_memberships m LEFT JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
    WHERE m.account_id=${accountId}::uuid AND m.user_id=${userId}::uuid`;
  if (!row || !isAccountRole(row.role)) return null;
  const customRole = customRoleOf(row);
  noteMaskedCustomMember(accountId, userId, customPhoneMask(customRole, row.mask_phone_numbers));
  return areaRole({ role: row.role, customRole }, area);
}

/** May this member use the feature, judged by the feature's own area and lists already read (no query)? */
export function customPermission(custom: CustomRole, permission: FeaturePermission, restrictions: ReadonlySet<string>): boolean {
  if (!isFeaturePermission(permission)) return false;
  const level = levelFor(custom, PERMISSION_AREAS[permission]);
  return !!level && hasMinRole(level, FEATURE_PERMISSIONS[permission])
    && !custom.restricted.includes(permission) && !restrictions.has(`${custom.baseRole}:${permission}`);
}

/** Everything a member may do, for the browser (GET /api/account/my-access); `restrictions` are the workspace's. */
export function accessOf(member: RoleHolder, restrictions: ReadonlySet<string>) {
  const { role, customRole } = member;
  return {
    name: customRole?.name ?? null,
    base_role: customRole?.baseRole ?? role,
    role: areaRole(member, 'own'),
    levels: Object.fromEntries(AREAS.map((area) => [area, areaRole(member, area) ?? 'none'])) as Record<Area, AccountRole | 'none'>,
    features: visiblePermissions().filter((permission) =>
      customRole ? customPermission(customRole, permission, restrictions) : effectivePermission(role, permission, restrictions)),
  };
}

/** Is this member's custom role based on admin? Then only the owner changes, limits or removes them, as with an admin. */
export async function hasAdminCustomRole(tx: Pick<TenantTransaction, '$queryRaw'>, accountId: string, userId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM account_memberships m
    JOIN account_roles r ON r.account_id=m.account_id AND r.id=m.custom_role_id
    WHERE m.account_id=${accountId}::uuid AND m.user_id=${userId}::uuid AND r.base_role='admin'`;
  return rows.length > 0;
}
