// /api/platform/status/incidents/**: super_admin with a recent two-step check only, the mutation check on every write, 404
// unless the status page is served in the app, bodies validated before the database is called.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError, UnauthorizedError } from '@/lib/auth/errors';

const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  mutationChecked: 0,
  list: vi.fn(), save: vi.fn(), publish: vi.fn(), post: vi.fn(), discard: vi.fn(), forget: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => { if (!h.session) throw new UnauthorizedError(); return h.session; },
  resolveSession: async () => h.session,
  assertMutation: async () => { h.mutationChecked += 1; },
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true, getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }), getPlatformPrisma: () => ({}),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/platform/db', () => ({ platformStaffRole: async () => h.staffRole, platformDbError: (e: unknown) => { throw e; } }));
vi.mock('@/lib/status/public', () => ({ healthHint: async () => false, forgetPublicStatus: h.forget }));
vi.mock('@/lib/platform/status-page', async (orig) => ({
  ...(await orig<object>()), listIncidents: h.list, saveIncident: h.save, publishIncident: h.publish, postIncidentUpdate: h.post, discardIncident: h.discard,
}));
import { GET, POST } from './incidents/route';
import { DELETE, PUT } from './incidents/[id]/route';
import { POST as PUBLISH } from './incidents/[id]/publish/route';
import { POST as UPDATE } from './incidents/[id]/updates/route';

const url = 'https://crm.test/api/platform/status/incidents';
const req = (method: string, body?: unknown) => new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const draft = { title: 'Slow sends', components: ['whatsapp'], impact: 'degraded', startedAt: '2027-03-10T10:00:00Z', body: 'We are looking.' };
const update = { version: 2, phase: 'resolved', impact: 'degraded', components: ['whatsapp'], body: 'Fixed.', notify: true };
const writes = () => [POST(req('POST', draft)), PUT(req('PUT', { ...draft, version: 1 }), params()), DELETE(req('DELETE', { version: 1 }), params()),
  PUBLISH(req('POST', { version: 1, notify: false }), params()), UPDATE(req('POST', update), params())];
const statuses = async () => Promise.all([GET(req('GET')), ...writes()].map(async (r) => (await r).status));

beforeEach(() => {
  vi.stubEnv('STATUS_PAGE_ENABLED', 'true');
  h.session = { userId: 'u1', sessionId: 's1', accountId: 'acc', user: { email: 'staff@bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = 'super_admin';
  h.mutationChecked = 0;
  h.list.mockResolvedValue({ incidents: [], subscriberCount: 4 });
  for (const f of [h.save, h.publish, h.post]) f.mockResolvedValue({ id: ID });
});
afterEach(() => vi.unstubAllEnvs());
const untouched = () => expect([h.list, h.save, h.publish, h.post, h.discard].every((f) => !f.mock.calls.length)).toBe(true);

describe('console status page routes', () => {
  it('lets a super admin do everything, each write checked and the public copy forgotten', async () => {
    expect(await statuses()).toEqual([200, 201, 200, 200, 200, 200]);
    expect(h.mutationChecked).toBe(5);
    expect(h.forget).toHaveBeenCalledTimes(5);
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ email: 'staff@bodhinox.test' }), expect.objectContaining({ title: 'Slow sends' }));
    expect(h.post).toHaveBeenCalledWith(expect.anything(), ID, update);
    expect(await (await GET(req('GET'))).json()).toMatchObject({ subscriberCount: 4, emailConnected: expect.any(Boolean), healthHint: false });
  });
  it('refuses signed-out, non-admin, other roles and an old two-step check before anything runs', async () => {
    const all = (status: number) => Array(6).fill(status);
    for (const role of ['billing', 'support']) { h.staffRole = role; expect(await statuses()).toEqual(all(403)); }
    h.staffRole = null;
    expect(await statuses()).toEqual(all(404));
    h.staffRole = 'super_admin'; h.mfa = { factor: true, mfa_verified_at: null };
    expect(await statuses()).toEqual(all(403));
    h.session = null;
    expect(await statuses()).toEqual(all(401));
    untouched();
  });
  it('is a 404 while the page is off or outside', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    expect(await statuses()).toEqual(Array(6).fill(404));
    vi.stubEnv('STATUS_PAGE_ENABLED', 'true'); vi.stubEnv('STATUS_PAGE_URL', 'https://status.example.test');
    expect(await statuses()).toEqual(Array(6).fill(404));
    untouched();
  });
  it('refuses bad bodies and ids before the database', async () => {
    const bad = [{ ...draft, x: 1 }, { ...draft, title: 'ab' }, { ...draft, title: 'a\nbcd' }, { ...draft, title: 'x'.repeat(121) }, { ...draft, components: [] },
      { ...draft, components: ['billing'] }, { ...draft, impact: 'none' }, { ...draft, body: ' ' }, { ...draft, body: 'y'.repeat(1001) }, { ...draft, body: 'a\u0007' },
      { ...draft, startedAt: 'yesterday' }, null];
    for (const body of bad) expect((await POST(req('POST', body))).status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
    expect((await PUT(req('PUT', draft), params())).status).toBe(400);
    expect((await PUBLISH(req('POST', { version: 1 }), params())).status).toBe(400);
    for (const over of [{ phase: 'x' }, { version: 0 }, { version: 1.5 }, { notify: 'yes' }]) expect((await UPDATE(req('POST', { ...update, ...over }), params())).status).toBe(400);
    expect((await PUBLISH(req('POST', { version: 1, notify: true }), params('nope'))).status).toBe(404);
    untouched();
    expect(h.forget).not.toHaveBeenCalled();
  });
  it('answers 409 stale_version for a repeated or outdated change', async () => {
    h.publish.mockRejectedValueOnce(new AuthError('stale_version', 409, 'stale_version'));
    const response = await PUBLISH(req('POST', { version: 1, notify: true }), params());
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('stale_version');
  });
});
