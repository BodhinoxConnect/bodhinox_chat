// /api/platform/announcements, /api/platform/announcements/:id/end and /api/platform/near-limits:
// announcements are super_admin only (billing and support get 403 platform_forbidden before anything
// runs), mutations pass the mutation check, bodies are validated before the database is called, and
// the near-limit list is open to every console role with workspace, limit, used and cap only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';
const ID = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  mutationChecked: 0,
  list: vi.fn(async () => [{ id: 'x', title: 'Hello' }]),
  create: vi.fn(async (_admin: unknown, input: Record<string, unknown>) => ({ id: 'new', ...input })),
  end: vi.fn(async () => ({ changed: true, announcement: { id: 'x', status: 'ended' } })),
  near: vi.fn(async () => [{ accountId: 'a', workspaceName: 'Acme', limitKey: 'seats', used: 9, cap: 10 }]),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: async () => { h.mutationChecked += 1; },
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
  getPlatformPrisma: () => ({}),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/platform/db', () => ({ platformStaffRole: async () => h.staffRole, platformDbError: (e: unknown) => { throw e; } }));
vi.mock('@/lib/platform/announcements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/announcements')>();
  return { ...actual, listAnnouncements: h.list, createAnnouncement: h.create, endAnnouncement: h.end, nearLimits: h.near };
});

import { GET, POST } from './route';
import { POST as END } from './[id]/end/route';
import { GET as NEAR } from '../near-limits/route';

const url = 'https://crm.test/api/platform/announcements';
const valid = () => ({
  title: 'Maintenance tonight', body: 'Sending pauses briefly.', link: 'https://status.bodhinox.test',
  audience: ['pro'], endsAt: new Date(Date.now() + 86_400_000).toISOString(), dismissible: true, reason: 'Planned upgrade window',
});
const post = (body: unknown) => POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
const end = (id: string, body: unknown) => END(new Request(`${url}/${id}/end`, { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  h.session = { userId: 'u1', sessionId: 's1', accountId: 'acc', user: { email: 'staff@bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = 'super_admin';
  h.mutationChecked = 0;
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('announcements routes', () => {
  it('lets a super_admin list, create (201) and end, each mutation passing the mutation check', async () => {
    expect((await GET(new Request(url))).status).toBe(200);
    const created = await post(valid());
    expect(created.status).toBe(201);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ email: 'staff@bodhinox.test', role: 'super_admin' }),
      expect.objectContaining({ title: 'Maintenance tonight', audience: ['pro'], link: 'https://status.bodhinox.test', startsAt: null }));
    const ended = await end(ID.toUpperCase(), { reason: 'Finished early today' });
    expect(ended.status).toBe(200);
    expect(h.end).toHaveBeenCalledWith(expect.anything(), ID, 'Finished early today');
    expect(h.mutationChecked).toBe(2);
  });

  it('refuses billing and support staff with platform_forbidden before anything runs', async () => {
    for (const role of ['billing', 'support']) {
      h.staffRole = role;
      for (const response of [await GET(new Request(url)), await post(valid()), await end(ID, { reason: 'Finished early today' })]) {
        expect(response.status).toBe(403);
        expect((await response.json()).code).toBe('platform_forbidden');
      }
    }
    expect(h.list).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.end).not.toHaveBeenCalled();
  });

  it('stays hidden for a non-admin and signed-out caller', async () => {
    h.staffRole = null;
    expect((await GET(new Request(url))).status).toBe(404);
    h.session = null;
    expect((await post(valid())).status).toBe(401);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('refuses invalid bodies with 400 before the database', async () => {
    const bad = [
      { ...valid(), link: 'http://status.bodhinox.test' },
      { ...valid(), link: 'javascript:alert(1)' },
      { ...valid(), title: '' },
      { ...valid(), title: 'x'.repeat(81) },
      { ...valid(), title: 'Two\nlines' },
      { ...valid(), body: 'y'.repeat(301) },
      { ...valid(), audience: [] },
      { ...valid(), audience: ['Pro Plan'] },
      { ...valid(), reason: 'short' },
      { ...valid(), endsAt: new Date(Date.now() - 1000).toISOString() },
      { ...valid(), startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() },
      { ...valid(), html: '<b>x</b>' },
    ];
    for (const body of bad) expect((await post(body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect((await end(ID, { reason: 'short' })).status).toBe(400);
    expect((await end('not-an-id', { reason: 'Finished early today' })).status).toBe(404);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.end).not.toHaveBeenCalled();
  });

  it('keeps announcement text as typed (plain text, never rewritten as markup)', async () => {
    await post({ ...valid(), title: '<b>Bold</b> & co', body: '<script>x</script>\r\nline two' });
    expect(h.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: '<b>Bold</b> & co', body: '<script>x</script>\nline two' }));
  });
});

describe('GET /api/platform/near-limits', () => {
  it('is open to every console role and returns workspace, limit, used and cap only', async () => {
    h.staffRole = 'support';
    const response = await NEAR(new Request('https://crm.test/api/platform/near-limits'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspaces: [{ accountId: 'a', workspaceName: 'Acme', limitKey: 'seats', used: 9, cap: 10 }] });
    h.mfa = { factor: true, mfa_verified_at: null };
    expect((await NEAR(new Request('https://crm.test/api/platform/near-limits'))).status).toBe(403);
  });
});
