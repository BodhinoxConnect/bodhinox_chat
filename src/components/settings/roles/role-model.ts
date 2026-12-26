/**
 * Custom roles in the browser (v3.2-b): the shapes of /api/account/roles and what the editor and the full table work out
 * from them. Pure. The server checks everything again when a role is saved.
 */
import type { AreaLevel, CustomBaseRole } from '@/lib/auth/custom-roles';
import type { RoleView } from '@/lib/auth/custom-role-store';
import type { FeaturePermission } from '@/lib/auth/permissions';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { AREAS, type Area } from '@/lib/auth/route-areas';

export type { AreaLevel, CustomBaseRole, RoleView };

/** GET /api/account/roles. */
export interface RolesAnswer {
  roles: RoleView[];
  limit: number;
  templates: { key: string; base_role: CustomBaseRole; access: Record<Area, AreaLevel>; restricted: string[]; can_create: boolean }[];
}

/** GET /api/account/permissions: the features and what the workspace leaves each built-in role. */
export interface PermissionsView {
  permissions: { key: string; minimum_role: AccountRole }[];
  roles: AccountRole[];
  matrix: Record<AccountRole, Record<string, boolean>>;
  editable_roles: AccountRole[];
}

export const LEVELS: readonly AreaLevel[] = ['none', 'viewer', 'agent', 'admin'];

/** The area of each feature: PERMISSION_AREAS of custom-roles.ts, which is server code. role-model.test.ts compares them. */
export const FEATURE_AREAS: Readonly<Record<FeaturePermission, Area>> = {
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
  'ai.assist': 'chats',
  'ai.assess': 'chats',
  'ai.insights': 'ai',
  'ai.knowledge': 'ai',
  'ai.settings': 'ai',
  'calls.use': 'calls',
  'calls.settings': 'calls',
};

export const featuresOf = (area: Area, view: PermissionsView) =>
  view.permissions.filter(({ key }) => FEATURE_AREAS[key as FeaturePermission] === area);

/** What the editor changes. An area that was not chosen yet follows the base role: one rank below it, as on the server. */
export interface RoleDraft {
  name: string;
  base_role: CustomBaseRole;
  access: Partial<Record<Area, AreaLevel>>;
  restricted: readonly string[];
}

/** The levels a base role offers: never above it. */
export const levelsFor = (base: CustomBaseRole): AreaLevel[] => LEVELS.filter((level) => level === 'none' || hasMinRole(base, level));

export function levelOf(role: Pick<RoleDraft, 'base_role' | 'access'>, area: Area): AreaLevel {
  const level = role.access[area] ?? (role.base_role === 'admin' ? 'agent' : 'viewer');
  return level === 'none' || hasMinRole(role.base_role, level) ? level : role.base_role;
}

/** Turned off for the base role in the whole workspace (the full table). */
export const offInWorkspace = (role: Pick<RoleDraft, 'base_role'>, feature: string, view: PermissionsView): boolean =>
  view.matrix[role.base_role]?.[feature] === false;

/** May someone with the role use the feature? */
export function featureOn(role: Omit<RoleDraft, 'name'>, { key, minimum_role }: PermissionsView['permissions'][number], view: PermissionsView): boolean {
  const level = levelOf(role, FEATURE_AREAS[key as FeaturePermission]);
  return level !== 'none' && hasMinRole(level, minimum_role) && !role.restricted.includes(key) && !offInWorkspace(role, key, view);
}

/** The body of a save. The base role goes along only for a new role. `restricted` keeps features this screen does not list. */
export function roleBody(draft: RoleDraft, isNew: boolean) {
  return {
    name: draft.name.trim(),
    ...(isNew && { base_role: draft.base_role }),
    access: Object.fromEntries(AREAS.map((area) => [area, levelOf(draft, area)])) as Record<Area, AreaLevel>,
    restricted: [...draft.restricted].sort(),
  };
}

export const opensNoPage = (role: Pick<RoleDraft, 'base_role' | 'access'>): boolean => AREAS.every((area) => levelOf(role, area) === 'none');
/** The chat list shows the contact of each chat; the server refuses the pair too. */
export const chatsNeedContacts = (role: Pick<RoleDraft, 'base_role' | 'access'>): boolean =>
  levelOf(role, 'chats') !== 'none' && levelOf(role, 'contacts') === 'none';

/** What a change does to the members who have the role. A lost feature is not named when its area is named as lost or lowered, a new one not when its area is raised. */
export function roleChange(before: RoleDraft, after: RoleDraft, view: PermissionsView) {
  const rank = (role: RoleDraft, area: Area) => LEVELS.indexOf(levelOf(role, area));
  const areaOf = (feature: PermissionsView['permissions'][number]) => FEATURE_AREAS[feature.key as FeaturePermission];
  /** On in `from` and off in `to`, without an area whose level explains it. */
  const features = (from: RoleDraft, to: RoleDraft) => view.permissions
    .filter((feature) => rank(to, areaOf(feature)) >= rank(from, areaOf(feature)) && featureOn(from, feature, view) && !featureOn(to, feature, view))
    .map(({ key }) => key);
  return {
    lost: AREAS.filter((area) => rank(after, area) === 0 && rank(before, area) > 0),
    lowered: AREAS.filter((area) => rank(after, area) > 0 && rank(after, area) < rank(before, area)),
    raised: AREAS.filter((area) => rank(after, area) > rank(before, area)),
    featuresLost: features(before, after),
    featuresGained: features(after, before),
    /** A feature taken away by hand whose level is now too low: the server does not keep that choice (custom-role-store.ts view()). */
    forgets: view.permissions.some((feature) => {
      const level = levelOf(after, areaOf(feature));
      return after.restricted.includes(feature.key) && (level === 'none' || !hasMinRole(level, feature.minimum_role));
    }),
  };
}

/** The refusals of the role routes that have their own text (`Settings.customRoles.errors`). */
const REFUSALS = ['name_taken', 'role_limit', 'owner_only', 'forbidden', 'role_not_found', 'not_found', 'role_in_use', 'role_changed', 'level_above_base',
  'chats_need_contacts', 'invalid_input'] as const;
export type RoleError = (typeof REFUSALS)[number] | 'too_fast' | 'failed';

/** Sends a change to a role route. */
export async function sendRole<T>(send: () => Promise<Response>): Promise<{ ok: true; body: T } | { ok: false; code: RoleError }> {
  try {
    const res = await send();
    const body = await res.json().catch(() => null);
    if (res.ok && body) return { ok: true, body: body as T };
    if (res.status === 429) return { ok: false, code: 'too_fast' };
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    return { ok: false, code: REFUSALS.find((known) => known === code) ?? 'failed' };
  } catch {
    return { ok: false, code: 'failed' };
  }
}
