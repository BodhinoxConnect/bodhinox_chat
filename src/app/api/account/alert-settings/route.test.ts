// GET/PUT /api/account/alert-settings (v1.3-a): off with the switch before the session is read, every member
// reads, only admins and owners save, bodies are validated, saving is rate limited. Real RLS:
// src/lib/notifications/alert-settings.integration.test.ts.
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
vi.mock('@/lib/notifications/alert-settings', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/alert-settings')>()),
  loadAlertSettings: h.load,
  saveAlertSettings: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';

const selectable = ['number_quality', 'flow_failed', 'webhook_disabled', 'usage_limit', 'ai_key_failing', 'sla_breach', 'handoff_unassigned'];
const put = (body: unknown) => PUT(new Request('http://x/api/account/alert-settings', { method: 'PUT', body: JSON.stringify(body) }));
const tenant = (role: string) => ({ accountId: ACCOUNT, userId: USER, role });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', '');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue([...selectable]);
  h.save.mockImplementation(async (_tenant: unknown, chosen: string[]) => chosen);
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/alert-settings', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put({ instant_events: [] })).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each([['viewer', false], ['agent', false], ['admin', true]])('lets a %s read (can manage: %s)', async (role, can_manage) => {
    h.role = role;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    // ai_key_failing can be chosen since v1.3-c.
    expect(await res.json()).toEqual({ settings: { instant_events: selectable }, urgent_events: selectable, can_manage, email_available: false, limits: { per_hour: 6 } });
    expect(h.load).toHaveBeenCalledWith(tenant(role));
  });

  it('offers assignments (A03 236) only while their switch is on', async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
    expect((await put({ instant_events: ['conversation_assigned'] })).status).toBe(400);
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    expect((await (await GET()).json()).urgent_events).toEqual([...selectable, 'conversation_assigned']);
    expect((await put({ instant_events: ['conversation_assigned'] })).status).toBe(200);
  });

  it.each(['agent', 'viewer'])('refuses a save by a %s', async (role) => {
    h.role = role;
    expect((await put({ instant_events: [] })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves the list as the admin and answers with it', async () => {
    const res = await put({ instant_events: ['sla_breach', 'flow_failed'] });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await res.json()).settings).toEqual({ instant_events: ['flow_failed', 'sla_breach'] });
    expect(h.save).toHaveBeenCalledWith(tenant('admin'), ['flow_failed', 'sla_breach'], selectable);
  });

  it.each([{}, { instant_events: ['mention'] }, { instant_events: ['template_approved'] }, { instant_events: [], extra: 1 }])('refuses %j', async (body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_events' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('limits how often a member can save', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put({ instant_events: [] })).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/account/alert-settings', {
      method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
  });
});
