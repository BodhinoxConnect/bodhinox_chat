import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[], queries: 0, header: null as string | null }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ authorization: 'Bearer token', ...(h.header ? { 'x-bodhinox-route': h.header } : {}) }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $queryRaw: async () => { h.queries++; return h.rows; } }), getPrisma: vi.fn(), getWorkerPrisma: vi.fn() }));
vi.mock('./jwt', () => ({ verifyAccessToken: async () => ({ sid: 's', sub: 'u', tenant_id: 'a', exp: Math.floor(Date.now() / 1000) + 900 }) }));

import {
  AREA_LEVELS, areaRole, customPermission, customRoleOf, customRolesEnabled, CUSTOM_BASE_ROLES, levelFor, memberAreaRole, PERMISSION_AREAS,
  permissionsAboveLevel, standingRole, tableRole, type AreaLevel, type CustomRole,
} from './custom-roles';
import { FEATURE_PERMISSIONS, PERMISSIONS } from './permissions';
import { hasMinRole, roleRank } from './roles';
import { AREAS } from './route-areas';
import { readRouteHeader, ROUTE_HEADER, setRouteHeader } from './route-header';
import { requireSession, resolveSession } from './session';
import { clearSessionCacheForTests } from './session-cache';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';

const role = (baseRole: CustomRole['baseRole'], access: CustomRole['access'] = {}, restricted: string[] = []): CustomRole =>
  ({ id: 'r', name: 'Billing', baseRole, access, restricted });

describe('custom role levels', () => {
  it('are never above the base role, for every base role and level', () => {
    for (const base of CUSTOM_BASE_ROLES)
      for (const level of AREA_LEVELS)
        for (const area of AREAS) {
          const got = levelFor(role(base, { [area]: level }), area);
          if (level === 'none') expect(got).toBeNull();
          else expect(got && roleRank(got), `${base} ${level}`).toBe(Math.min(roleRank(level), roleRank(base)));
        }
  });

  it('are one rank below the base role in an area the role does not mention, lowest viewer', () => {
    for (const area of AREAS) {
      expect(levelFor(role('admin'), area)).toBe('agent');
      expect(levelFor(role('agent'), area)).toBe('viewer');
      expect(levelFor(role('viewer'), area)).toBe('viewer');
    }
  });

  it('give nothing for a level nobody knows', () => {
    expect(levelFor(role('admin', { chats: 'owner' as AreaLevel }), 'chats')).toBeNull();
    expect(areaRole({ role: 'agent', customRole: role('admin', { chats: undefined }) }, 'chats')).toBe('agent');
  });

  it('keep a standing role of agent only with Use or Manage on chats', () => {
    expect(standingRole(role('admin', { chats: 'admin' }))).toBe('agent');
    expect(standingRole(role('admin'))).toBe('agent');
    expect(standingRole(role('admin', { chats: 'viewer' }))).toBe('viewer');
    expect(standingRole(role('admin', { chats: 'none' }))).toBe('viewer');
    expect(standingRole(role('agent'))).toBe('viewer');
    expect(standingRole(role('viewer', { chats: 'admin' }))).toBe('viewer');
    // Workspace administration runs with it: never admin.
    expect(areaRole({ role: 'agent', customRole: role('admin', Object.fromEntries(AREAS.map((a) => [a, 'admin']))) }, 'own')).toBe('agent');
  });

  it('leave a member without a custom role alone', () => {
    for (const area of [...AREAS, 'own', 'outside'] as const) expect(areaRole({ role: 'admin' }, area)).toBe('admin');
    expect(tableRole({ role: 'viewer' }, 'deals')).toBe('viewer');
    expect(tableRole({ role: 'agent', customRole: role('agent') }, 'api_keys')).toBeNull();
  });

  it('close every area when the role cannot be read', () => {
    for (const row of [{ custom_role_id: 'x' }, { custom_role_id: 'x', custom_base_role: 'owner', custom_access: {} }, { custom_role_id: 'x', custom_base_role: 'admin', custom_access: [] }]) {
      const broken = customRoleOf(row)!;
      for (const area of AREAS) expect(levelFor(broken, area)).toBeNull();
      expect(broken.restricted).toEqual(PERMISSIONS);
    }
    expect(customRoleOf({})).toBeUndefined();
    expect(customRoleOf({ custom_role_id: 'x', custom_base_role: 'admin', custom_access: { shop: 'root', moon: 'admin' } })!.access).toEqual({ shop: 'none' });
  });

  it('list the features above the level of their own area', () => {
    expect(Object.keys(PERMISSION_AREAS).sort()).toEqual([...PERMISSIONS].sort());
    for (const base of CUSTOM_BASE_ROLES) {
      const custom = role(base, { campaigns: 'admin', chats: 'none' });
      const above = permissionsAboveLevel(custom);
      for (const p of PERMISSIONS) {
        const level = levelFor(custom, PERMISSION_AREAS[p]);
        expect(above.includes(p), `${base} ${p}`).toBe(!level || !hasMinRole(level, FEATURE_PERMISSIONS[p]));
      }
      expect(above).toContain('ai.assist');
    }
  });

  it('check a feature against the area, the role\'s list and the base role\'s restrictions', () => {
    const custom = role('agent', { campaigns: 'agent', chats: 'agent' }, ['ai.assist']);
    expect(customPermission(custom, 'campaigns.send', new Set())).toBe(true);
    expect(customPermission(custom, 'campaigns.send', new Set(['agent:campaigns.send']))).toBe(false);
    expect(customPermission(custom, 'campaigns.send', new Set(['viewer:campaigns.send']))).toBe(true);
    expect(customPermission(custom, 'ai.assist', new Set())).toBe(false);
    expect(customPermission(custom, 'flows.publish', new Set())).toBe(false);
    expect(customPermission(custom, 'contacts.export', new Set())).toBe(false);
  });

  it('are behind a switch that is off unless exactly true', () => {
    expect(customRolesEnabled({})).toBe(false);
    for (const value of ['', '1', 'TRUE', 'yes']) expect(customRolesEnabled({ CUSTOM_ROLES_ENABLED: value })).toBe(false);
    expect(customRolesEnabled({ CUSTOM_ROLES_ENABLED: 'true' })).toBe(true);
  });
});

describe('the address the proxy tells', () => {
  beforeEach(() => vi.stubEnv('AUTH_JWT_PRIVATE_KEY', 'test-key'));

  it('is read back only as we signed it', () => {
    const headers = new Headers({ [ROUTE_HEADER]: `${'0'.repeat(64)}./api/billing` });
    expect(readRouteHeader(headers)).toBeNull();
    setRouteHeader(headers, '/api/contacts');
    const value = headers.get(ROUTE_HEADER)!;
    expect(readRouteHeader(headers)).toBe('/api/contacts');
    for (const bad of [value.replace('/api/contacts', '/api/billing'), '/api/contacts', '', value.slice(1), `${value}/x`])
      expect(readRouteHeader(new Headers({ [ROUTE_HEADER]: bad })), bad).toBeNull();
    vi.stubEnv('AUTH_JWT_PRIVATE_KEY', 'another-key');
    expect(readRouteHeader(headers)).toBeNull();
  });

  it('is removed when it cannot be signed', () => {
    vi.stubEnv('AUTH_JWT_PRIVATE_KEY', '');
    const headers = new Headers({ [ROUTE_HEADER]: 'forged' });
    setRouteHeader(headers, '/api/contacts');
    expect(headers.has(ROUTE_HEADER)).toBe(false);
  });
});

describe('the role of a request', () => {
  const row = (extra: object = {}) => ({ user_id: 'u', account_id: 'a', role: 'agent', csrf_hash: 'c', email: 'e', full_name: 'n',
    expires_at: new Date(Date.now() + 900_000), created_at: new Date(), enrollment_only: false, ...extra });
  const custom = { custom_role_id: 'r1', custom_role_name: 'Billing', custom_base_role: 'admin', custom_access: { billing: 'admin', chats: 'none', contacts: 'viewer' }, custom_restricted: [] };
  const at = (path: string) => requireSession(new Request(`https://crm.test${path}`, { headers: { authorization: 'Bearer token' } }));
  const signed = (path: string) => { const headers = new Headers(); setRouteHeader(headers, path); return headers.get(ROUTE_HEADER); };
  beforeEach(() => { clearSessionCacheForTests(); vi.stubEnv('AUTH_JWT_PRIVATE_KEY', 'test-key'); h.queries = 0; h.header = null; });

  it('stays the member\'s own role without a custom role, whatever the address', async () => {
    h.rows = [row()];
    for (const path of ['/api/billing/subscription', '/api/not-listed', '/inbox']) expect((await at(path)).role).toBe('agent');
    expect(await requireSession()).not.toHaveProperty('customRole');
    expect(h.queries).toBe(1);
  });

  it('is the level of the address\'s area, also from the short cache', async () => {
    h.rows = [row({ role: 'viewer', ...custom })];
    expect((await at('/api/billing/subscription')).role).toBe('admin');
    expect((await at('/api/contacts/search')).role).toBe('viewer');
    expect((await at('/api/broadcasts/usage')).role).toBe('agent');
    expect((await at('/api/account/members')).role).toBe('viewer');
    expect((await at('/billing')).role).toBe('viewer');
    await expect(at('/api/inbox/conversations')).rejects.toMatchObject({ status: 403 });
    await expect(at('/api/not-listed')).rejects.toMatchObject({ status: 403 });
    expect(h.queries).toBe(1);
  });

  it('comes from the signed header when there is no request; a missing or forged one gives no access', async () => {
    h.rows = [row({ role: 'viewer', ...custom })];
    h.header = signed('/api/billing/subscription');
    expect((await requireSession()).role).toBe('admin');
    h.header = signed('/api/inbox/conversations');
    await expect(resolveSession()).rejects.toMatchObject({ status: 403 });
    for (const header of [null, '/api/billing/subscription', `${'a'.repeat(64)}./api/billing/subscription`]) {
      h.header = header;
      await expect(resolveSession()).rejects.toMatchObject({ status: 403 });
    }
  });

  it('keeps a masked member\'s numbers masked where the role is admin, and forgets it with the role', async () => {
    const tx = { $queryRawUnsafe: vi.fn() };
    const admin = { accountId: 'a', userId: 'u', role: 'admin' as const };
    h.rows = [row({ role: 'viewer', mask_phone_numbers: true, ...custom })];
    await at('/api/billing/subscription');
    expect(await loadPhoneMask(tx, admin)).toBe(true);
    clearSessionCacheForTests();
    h.rows = [row({ role: 'admin', mask_phone_numbers: true })];
    await at('/api/billing/subscription');
    expect(await loadPhoneMask(tx, admin)).toBe(false);
    expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('is read the same way for a stored member in a job', async () => {
    const tx = (rows: unknown[]) => ({ $queryRaw: async () => rows }) as never;
    expect(await memberAreaRole(tx([{ role: 'viewer', ...custom }]), 'a', 'u2', 'billing')).toBe('admin');
    expect(await memberAreaRole(tx([{ role: 'viewer', ...custom }]), 'a', 'u2', 'chats')).toBeNull();
    expect(await memberAreaRole(tx([{ role: 'owner' }]), 'a', 'u2', 'chats')).toBe('owner');
    expect(await memberAreaRole(tx([]), 'a', 'u2', 'chats')).toBeNull();
  });
});
