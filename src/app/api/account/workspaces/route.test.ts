// GET /api/account/workspaces: the switcher's list (caller's own memberships, channel names only)
// and the unchanged ?slug= lookup. The database layers are faked; the real roles and RLS are
// covered by src/lib/account/workspace-switcher.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CURRENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  signedIn: true,
  authSql: [] as string[],
  authValues: [] as unknown[][],
  tenants: [] as unknown[],
  memberships: [] as { id: string; name: string; slug: string | null; role: string; is_demo: boolean }[],
  numbers: {} as Record<string, { display_name: string | null; total: number }[]>,
  instagram: {} as Record<string, { username: string | null; total: number }[]>,
}));

vi.mock('@/lib/auth/session', async () => {
  const { UnauthorizedError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => {
      if (!h.signedIn) throw new UnauthorizedError();
      return { userId: USER, accountId: CURRENT, role: 'owner', sessionId: 's' };
    },
    assertMutation: vi.fn(),
  };
});
vi.mock('@/lib/auth/service', () => ({ switchTenant: vi.fn() }));
vi.mock('@/lib/auth/cookies', () => ({ setAccessCookie: vi.fn() }));
vi.mock('@/lib/account/welcome-email', () => ({ sendWorkspaceWelcome: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({
  getAuthPrisma: () => ({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      h.authSql.push(sql);
      h.authValues.push(values);
      if (sql.includes('lower(a.slug)')) return [{ id: OTHER, name: 'Other shop' }];
      return h.memberships;
    },
  }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (tenant: { accountId: string }, fn: (tx: unknown) => unknown) => {
    h.tenants.push(tenant);
    return fn({
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        // Every channel read is scoped to the tenant it runs in.
        expect(values[0]).toBe(tenant.accountId);
        if (sql.includes('FROM whatsapp_config')) return h.numbers[tenant.accountId] ?? [];
        if (sql.includes('FROM instagram_accounts')) return h.instagram[tenant.accountId] ?? [];
        throw new Error(`unexpected query: ${sql}`);
      },
    });
  },
}));

import { GET } from './route';

const get = (query = '') => GET(new Request(`http://x/api/account/workspaces${query}`));

beforeEach(() => {
  h.signedIn = true;
  h.authSql = [];
  h.authValues = [];
  h.tenants = [];
  h.memberships = [
    { id: CURRENT, name: 'Main shop', slug: 'main-shop', role: 'owner', is_demo: false },
    { id: OTHER, name: 'Other shop', slug: null, role: 'agent', is_demo: true },
  ];
  h.numbers = {
    [CURRENT]: [{ display_name: 'Sales', total: 4 }, { display_name: null, total: 4 }, { display_name: ' Support ', total: 4 }],
  };
  h.instagram = { [CURRENT]: [{ username: 'mainshop', total: 1 }] };
});

describe('GET /api/account/workspaces', () => {
  it('needs a session', async () => {
    h.signedIn = false;
    const res = await get();
    expect(res.status).toBe(401);
    expect(h.authSql).toHaveLength(0);
  });

  it("lists the caller's memberships with channel names and full counts, uncached", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({
      workspaces: [
        {
          accountId: CURRENT, name: 'Main shop', slug: 'main-shop', role: 'owner', current: true, isDemo: false,
          whatsappNumbers: 4, instagramAccounts: 1, channels: { whatsapp: ['Sales', 'Support'], instagram: ['@mainshop'] },
        },
        {
          accountId: OTHER, name: 'Other shop', slug: null, role: 'agent', current: false, isDemo: true,
          whatsappNumbers: 0, instagramAccounts: 0, channels: { whatsapp: [], instagram: [] },
        },
      ],
    });
    // Memberships are looked up by the session's user only, current first, capped.
    expect(h.authSql[0]).toContain('m.user_id=?::uuid');
    expect(h.authValues[0]).toEqual([USER, CURRENT, 50]);
    // Each summary is read inside that workspace's tenant, as the member with its role.
    expect(h.tenants).toEqual([
      { accountId: CURRENT, userId: USER, role: 'owner' },
      { accountId: OTHER, userId: USER, role: 'agent' },
    ]);
  });

  it('ignores any account id the browser sends', async () => {
    await get(`?accountId=${OTHER}&account_id=${OTHER}`);
    expect(h.authValues[0]).toEqual([USER, CURRENT, 50]);
  });

  it('skips a membership with an unknown role', async () => {
    h.memberships = [{ id: OTHER, name: 'Odd', slug: null, role: 'superuser', is_demo: false }];
    expect(await (await get()).json()).toEqual({ workspaces: [] });
    expect(h.tenants).toHaveLength(0);
  });

  it('keeps the ?slug= lookup unchanged', async () => {
    const res = await get('?slug=other-shop');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ workspace: { accountId: OTHER, name: 'Other shop', current: false } });
    expect(h.tenants).toHaveLength(0);
    // An empty or invalid link name still answers null, not the list.
    expect(await (await get('?slug=')).json()).toEqual({ workspace: null });
  });
});
