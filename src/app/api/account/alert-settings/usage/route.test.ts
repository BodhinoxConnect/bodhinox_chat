// GET/PUT /api/account/alert-settings/usage (v1.3-e): off with the switch before the session is read, admins and
// owners only, bodies are validated, saving is rate limited. Real RLS:
// src/lib/billing/usage-alert-settings.integration.test.ts.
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
vi.mock('@/lib/billing/usage-alert-settings', async (original) => ({
  ...(await original<typeof import('@/lib/billing/usage-alert-settings')>()),
  loadUsageAlertSettings: h.load,
  saveUsageAlertSettings: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';
import { UsageAlertSettingsError } from '@/lib/billing/usage-alert-settings';

const input = { thresholds: [80, 100], recipients: null, spend_alert_amount: null };
const view = {
  settings: { ...input, spend_alert_currency: null },
  admins: [{ user_id: USER, name: 'Asha', role: 'admin' }],
  spend: { currency: 'INR', month_to_date: 12.5, synced_at: null },
};
const shape = { ...view, defaults: { thresholds: [80, 90, 100] }, limits: { max_thresholds: 4, min_threshold: 10, max_recipients: 20 } };
const put = (body: unknown) => PUT(new Request('http://x/api/account/alert-settings/usage', { method: 'PUT', body: JSON.stringify(body) }));
const tenant = { accountId: ACCOUNT, userId: USER, role: 'admin' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue(view);
  h.save.mockResolvedValue(view);
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/alert-settings/usage', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put(input)).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
    h.role = role;
    expect((await GET()).status).toBe(403);
    expect((await put(input)).status).toBe(403);
    expect(h.load).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('answers the settings, the people and the figures, uncached', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual(shape);
    expect(h.load).toHaveBeenCalledWith(tenant);
  });

  it('saves as the admin, with 100 added, and answers the same shape', async () => {
    const res = await put({ thresholds: [60], recipients: [USER], spend_alert_amount: 500 });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual(shape);
    expect(h.save).toHaveBeenCalledWith(tenant, { thresholds: [60, 100], recipients: [USER], spend_alert_amount: 500 });
  });

  it.each([
    [{ ...input, thresholds: [5] }, 'invalid_thresholds'], [{ ...input, extra: 1 }, 'invalid_thresholds'],
    [{ ...input, recipients: [] }, 'invalid_recipients'], [{ ...input, spend_alert_amount: 0 }, 'invalid_amount'],
  ])('refuses %j with %s', async (body, code) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code, code });
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each(['invalid_recipients', 'no_cost_data'] as const)('answers 400 %s from the save', async (code) => {
    h.save.mockRejectedValue(new UsageAlertSettingsError(code));
    const res = await put(input);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code, code });
  });

  it('limits how often a member can save', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(input)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sits behind the proxy’s CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/account/alert-settings/usage', {
      method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}',
    }));
    expect(response.status).toBe(403);
  });
});
