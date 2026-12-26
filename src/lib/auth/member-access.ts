/**
 * What the signed-in member may do, for the screens (v3.2-a custom roles). Only a member with a custom role has one; for
 * everyone else the role alone decides, as before. It shows and hides; the server checks every request itself.
 */
import { hasMinRole, isAccountRole, type AccountRole } from './roles';
import type { Area, RouteArea } from './route-areas';

export interface MemberAccess {
  /** The custom role's name; null while GET /api/account/my-access could not be read. */
  name: string | null;
  /** The role outside the areas: own account and workspace administration. */
  role: AccountRole;
  /** The level of each area, null for no access. An area that is not here can be looked at (its API still decides). */
  levels: Partial<Record<Area, AccountRole | null>>;
}

/** From GET /api/account/my-access. A level this code does not know is no access. */
export function parseAccess(body: unknown): MemberAccess | null {
  const { name, role, levels } = (body ?? {}) as { name?: unknown; role?: unknown; levels?: unknown };
  if (!isAccountRole(role) || !levels || typeof levels !== 'object') return null;
  return {
    name: typeof name === 'string' ? name : null,
    role,
    levels: Object.fromEntries(Object.entries(levels).map(([area, level]) => [area, isAccountRole(level) ? level : null])),
  };
}

/**
 * While my-access cannot be read: chats at the role the session gives (it is agent only when chats is agent or higher),
 * every other area read only. So no button is offered that the role may not have, and no page is lost.
 */
export const unknownAccess = (standing: AccountRole): MemberAccess => ({ name: null, role: standing, levels: { chats: standing } });

/** The member's role in an area, null for no access. Without a custom role: their role. */
export function roleIn(member: { accountRole: AccountRole | null; access?: MemberAccess | null }, area: RouteArea): AccountRole | null {
  const { access } = member;
  if (!access) return member.accountRole;
  if (area === 'own' || area === 'outside') return access.role;
  const level = access.levels[area];
  return level === undefined ? 'viewer' : level;
}

export const atLeast = (role: AccountRole | null, min: AccountRole): boolean => role !== null && hasMinRole(role, min);
