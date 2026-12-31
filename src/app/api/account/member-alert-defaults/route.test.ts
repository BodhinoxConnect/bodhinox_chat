// GET/PUT /api/account/member-alert-defaults (v3.0-g): off with the switch before the session is read, admins and
// owners only, bodies are validated, saving is rate limited. Real RLS:
// src/lib/notifications/member-alert-defaults.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), load: vi.fn(), save: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), limit: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session, resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation,
}));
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
vi.mock('@/lib/notifications/member-alert-defaults', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/member-alert-defaults')>()),
  loadMemberAlertDefaults: h.load,
  saveMemberAlertDefaults: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';

const SINCE = '2027-03-19T00:00:00.000Z';
const defaults = { events: [{ event: 'mention', in_app: true, email: true, push: false }], sound: true, sound_volume: 50 };
const put = (body: unknown) => PUT(new Request('http://x/api/account/member-alert-defaults', { method: 'PUT', body: JSON.stringify(body) }));
const tenant = (role: string) => ({ accountId: ACCOUNT, userId: USER, role });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MESSAGE_SOUND_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', '');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue({ defaults: null, since: null });
  h.save.mockImplementation(async (_tenant: unknown, value: unknown) => ({ defaults: value, since: value ? SINCE : null }));
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/member-alert-defaults', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('MESSAGE_SOUND_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put({ defaults })).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
    h.role = role;
    expect((await GET()).status).toBe(403);
    expect((await put({ defaults })).status).toBe(403);
    expect(h.load).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each(['admin', 'owner'])('lets an %s read, save and remove', async (role) => {
    h.role = role;
    const read = await GET();
    expect(read.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await read.json();
    expect(body).toMatchObject({ defaults: null, since: null, email_available: false });
    // The built-in choice of every event this workspace can see, to start from.
    expect(body.events).toContainEqual({ event: 'mention', in_app: true, email: expect.any(Boolean), push: expect.any(Boolean) });
    expect(body.events.map((e: { event: string }) => e.event)).not.toContain('incoming_call');
    expect(h.load).toHaveBeenCalledWith(tenant(role));
    expect(await (await put({ defaults })).json()).toMatchObject({ defaults, since: SINCE });
    expect(h.save).toHaveBeenLastCalledWith(tenant(role), defaults);
    expect(await (await put({ defaults: null })).json()).toMatchObject({ defaults: null, since: null });
    expect(h.save).toHaveBeenLastCalledWith(tenant(role), null);
  });

  it.each([{}, { defaults, extra: 1 }, { defaults: { ...defaults, sound_volume: 101 } },
    { defaults: { ...defaults, events: [{ ...defaults.events[0], event: 'incoming_call' }] } }])('refuses %j', async (body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_defaults', code: 'invalid_defaults' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('does not let an admin preset the assignment alert (A03 236): only the member turns it on', async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    expect((await (await GET()).json()).events.map((e: { event: string }) => e.event)).not.toContain('conversation_assigned');
    expect((await put({ defaults: { ...defaults, events: [{ ...defaults.events[0], event: 'conversation_assigned' }] } })).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('limits how often an admin can save', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put({ defaults })).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/account/member-alert-defaults', {
      method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
  });
});
