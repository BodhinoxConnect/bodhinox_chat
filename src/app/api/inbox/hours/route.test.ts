// v3.0-c: the /api/inbox/hours routes: switch, roles, mutation checks, strict bodies and coded errors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), mutation: vi.fn(), limit: vi.fn(),
  list: vi.fn(), add: vi.fn(), remove: vi.fn(), override: vi.fn(), shifts: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/inbox/hours-settings', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/hours-settings')>()),
  listHours: h.list, addHoliday: h.add, removeHoliday: h.remove, setOverride: h.override, setMemberShifts: h.shifts,
}));

import { HoursError } from '@/lib/inbox/hours-settings';
import { GET } from './route';
import { DELETE, POST } from './holidays/route';
import { PUT as PUT_OVERRIDE } from './overrides/route';
import { PUT as PUT_SHIFTS } from './shifts/route';

const tenant = { accountId: ACCOUNT, userId: USER, role: 'admin' };
const req = (method: string, body: unknown) => new Request('http://x', { method, body: JSON.stringify(body) });
const holiday = { name: 'Diwali', date: '2027-10-29', yearly: false };
const week = { mon: [{ start: '09:00', end: '18:00' }] };
const writes: [string, (request: Request) => Promise<Response>, string, Record<string, unknown>, ReturnType<typeof vi.fn>][] = [
  ['add holiday', POST, 'POST', holiday, h.add],
  ['remove holiday', DELETE, 'DELETE', { id: ID }, h.remove],
  ['override', PUT_OVERRIDE, 'PUT', { scope: 'team', id: ID, week }, h.override],
  ['shifts', PUT_SHIFTS, 'PUT', { user_id: ID, week }, h.shifts],
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockReturnValue(undefined);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: Date.now() + 1000 });
  h.list.mockResolvedValue({ holidays: [], overrides: [], shifts: {} });
  h.add.mockImplementation(async (_t: unknown, input: object) => ({ id: ID, ...input }));
  h.remove.mockResolvedValue(undefined);
  h.override.mockResolvedValue([{ scope: 'team', id: ID, week }]);
  h.shifts.mockResolvedValue(week);
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/inbox/hours', () => {
  it('answers 404 everywhere while the switch is off, before the session is read', async () => {
    vi.stubEnv('WORKING_HOURS_V2_ENABLED', '');
    expect((await GET()).status).toBe(404);
    for (const [name, handler, method, body] of writes) expect((await handler(req(method, body))).status, name).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('lets a viewer read, uncached', async () => {
    h.role = 'viewer';
    const res = await GET();
    expect([res.status, res.headers.get('Cache-Control')]).toEqual([200, 'private, no-store']);
    expect(await res.json()).toEqual({ holidays: [], overrides: [], shifts: {} });
    expect(h.list).toHaveBeenCalledWith({ ...tenant, role: 'viewer' });
  });

  it.each(writes)('%s: admins only, with the mutation check, the rate limit and a strict body', async (_name, handler, method, body, action) => {
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await handler(req(method, body))).status).toBe(403);
    }
    h.role = 'admin';
    expect((await handler(req(method, { ...body, account_id: ID }))).status).toBe(400);
    expect((await handler(req(method, null))).status).toBe(400);
    h.limit.mockResolvedValueOnce({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await handler(req(method, body))).status).toBe(429);
    h.mutation.mockImplementationOnce(() => { throw new Error('csrf'); });
    expect((await handler(req(method, body))).status).toBeGreaterThanOrEqual(400);
    expect(action).not.toHaveBeenCalled();
    expect((await handler(req(method, body))).status).toBe(method === 'POST' ? 201 : 200);
    expect(h.limit).toHaveBeenLastCalledWith(`inboxHours:${USER}`, expect.anything());
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][0]).toEqual(tenant);
  });

  it('passes the parsed body on; week null removes an override', async () => {
    expect(await (await POST(req('POST', holiday))).json()).toEqual({ holiday: { id: ID, ...holiday } });
    await PUT_OVERRIDE(req('PUT', { scope: 'number', id: ID, week: null }));
    expect(h.override).toHaveBeenCalledWith(tenant, { scope: 'number', id: ID, week: null });
    expect((await PUT_OVERRIDE(req('PUT', { scope: 'web_widget', id: ID, week }))).status).toBe(400);
    expect(await (await PUT_SHIFTS(req('PUT', { user_id: ID, week }))).json()).toEqual({ shifts: week });
    expect(h.shifts).toHaveBeenCalledWith(tenant, ID, week);
  });

  it.each([
    ['duplicate_holiday', 409], ['holiday_limit', 409], ['invalid_holiday', 400], ['not_found', 404],
  ] as const)('maps %s to %i with its text', async (code, status) => {
    h.add.mockRejectedValueOnce(new HoursError(code, status));
    const res = await POST(req('POST', holiday));
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(body.error).not.toContain('inboxHours');
  });
});
