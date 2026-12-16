// The console data routes (owners, workspace channels, activity, team) behave like every other
// /api/platform route: 404 without PLATFORM_DATABASE_URL and to non-admins, 401 signed out, MFA first,
// permission 'read' (every platform role has it), and only then the read-only platform functions.
// Malformed ids answer 404 and malformed pages 400 without reaching the database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId?: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  configured: true,
  staffRole: null as string | null,
  rateLimited: false,
  db: {
    platformOwners: vi.fn(async (): Promise<unknown[]> => []),
    platformOwner: vi.fn(async (): Promise<unknown> => ({ userId: '22222222-2222-4222-8222-222222222222', workspaces: [] })),
    platformTenantChannels: vi.fn(async (): Promise<unknown> => ({ whatsappNumbers: [], instagramAccounts: [], channels: [] })),
    platformTenantActivity: vi.fn(async (): Promise<unknown> => ({ days: 30, series: [] })),
    platformTenantMembers: vi.fn(async (): Promise<unknown> => []),
  },
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: async () => {},
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => h.configured,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: !h.rateLimited }) }));
vi.mock('@/lib/platform/db', () => ({ ...h.db, platformStaffRole: async () => h.staffRole }));

import { GET as ownersGET } from './owners/route';
import { GET as ownerGET } from './owners/[userId]/route';
import { GET as channelsGET } from './tenants/[id]/channels/route';
import { GET as activityGET } from './tenants/[id]/activity/route';
import { GET as membersGET } from './tenants/[id]/members/route';

const req = (path: string) => new Request(`https://crm.test${path}`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const calls: [string, () => Promise<Response>][] = [
  ['owners', () => ownersGET(req('/api/platform/owners'))],
  ['owner', () => ownerGET(req(`/api/platform/owners/${USER}`), { params: Promise.resolve({ userId: USER }) })],
  ['channels', () => channelsGET(req(`/api/platform/tenants/${ACCOUNT}/channels`), params(ACCOUNT))],
  ['activity', () => activityGET(req(`/api/platform/tenants/${ACCOUNT}/activity`), params(ACCOUNT))],
  ['members', () => membersGET(req(`/api/platform/tenants/${ACCOUNT}/members`), params(ACCOUNT))],
];

const reachedDatabase = () => Object.values(h.db).some((fn) => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  h.configured = true;
  h.session = { userId: 'u1', sessionId: 's1', user: { email: 'Ops@Bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = null;
  h.rateLimited = false;
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform console data routes', () => {
  it.each(calls)('%s: 404 without PLATFORM_DATABASE_URL and for a non-admin; 401 signed out', async (_name, call) => {
    h.configured = false;
    expect((await call()).status).toBe(404);
    h.configured = true;
    h.session = { userId: 'u2', sessionId: 's2', user: { email: 'owner@customer.example' } };
    expect((await call()).status).toBe(404);
    h.session = null;
    expect((await call()).status).toBe(401);
    expect(reachedDatabase()).toBe(false);
  });

  it.each(calls)('%s: asks for MFA first, then serves every platform role, and is rate limited', async (_name, call) => {
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    expect((await (await call()).json()).code).toBe('mfa_step_up_required');
    expect(reachedDatabase()).toBe(false);
    h.mfa = { factor: true, mfa_verified_at: new Date() };
    h.rateLimited = true;
    expect((await call()).status).toBe(429);
    h.rateLimited = false;
    for (const role of ['support', 'billing']) {
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'someone-else@bodhinox.test');
      h.staffRole = role;
      expect((await call()).status, role).toBe(200);
    }
    expect(reachedDatabase()).toBe(true);
  });

  it('pages owners with a stable (signed-up, user id) cursor and validates the query', async () => {
    const row = (userId: string, cursorAt: string) => ({ userId, name: 'A', email: 'a@x.test', signedUpAt: cursorAt, lastSignInAt: null,
      workspaceCount: 1, workspaces: [], cursorAt });
    h.db.platformOwners.mockResolvedValueOnce([row(USER, '2026-12-01T10:00:00.123456Z'), row(ACCOUNT, '2026-12-01T10:00:00.123456Z')]);
    const res = await ownersGET(req('/api/platform/owners?limit=2&search=%20Acme%20'));
    const body = await res.json();
    expect(h.db.platformOwners).toHaveBeenCalledWith({ search: 'Acme', cursor: null, limit: 2 });
    expect(body.nextCursor).toBe(`2026-12-01T10:00:00.123456Z|${ACCOUNT}`);
    expect(body.owners[0]).not.toHaveProperty('cursorAt');

    await ownersGET(req(`/api/platform/owners?cursor=${encodeURIComponent(body.nextCursor)}`));
    expect(h.db.platformOwners).toHaveBeenLastCalledWith({ search: null, cursor: { at: '2026-12-01T10:00:00.123456Z', userId: ACCOUNT }, limit: 50 });
    h.db.platformOwners.mockClear();
    for (const q of ['limit=0', 'limit=101', 'limit=x', 'cursor=2026-12-01', `cursor=2026-12-01T10:00:00Z|nope`, `cursor=${USER}`])
      expect((await ownersGET(req(`/api/platform/owners?${q}`))).status, q).toBe(400);
    expect(reachedDatabase()).toBe(false);
  });

  it('answers 404 for malformed or unknown ids and 400 for days outside 7..90', async () => {
    expect((await ownerGET(req('/api/platform/owners/x'), { params: Promise.resolve({ userId: 'x' }) })).status).toBe(404);
    expect((await channelsGET(req('/api/platform/tenants/x/channels'), params('x'))).status).toBe(404);
    expect((await membersGET(req('/api/platform/tenants/x/members'), params('x'))).status).toBe(404);
    expect((await activityGET(req('/api/platform/tenants/x/activity'), params('x'))).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
    for (const days of ['6', '91', '7.5', 'x'])
      expect((await activityGET(req(`/api/platform/tenants/${ACCOUNT}/activity?days=${days}`), params(ACCOUNT))).status, days).toBe(400);
    expect(reachedDatabase()).toBe(false);
    await activityGET(req(`/api/platform/tenants/${ACCOUNT.toUpperCase()}/activity?days=90`), params(ACCOUNT.toUpperCase()));
    expect(h.db.platformTenantActivity).toHaveBeenCalledWith(ACCOUNT, 90);
    h.db.platformOwner.mockResolvedValueOnce(null);
    h.db.platformTenantChannels.mockResolvedValueOnce(null);
    h.db.platformTenantActivity.mockResolvedValueOnce(null);
    h.db.platformTenantMembers.mockResolvedValueOnce(null);
    for (const [, call] of calls.slice(1)) expect((await call()).status).toBe(404);
  });
});
