// GET/POST /api/analytics/message-log/export (v1.3-n): every guard before a run is stored.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', sessions: 0, mutationOk: true, permitted: true, masked: false, plan: true, fail: null as unknown, requests: [] as unknown[] }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    h.sessions += 1;
    return { userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111', role: h.role, sessionId: 's' };
  },
  assertMutation: async () => {
    if (!h.mutationOk) {
      const { ForbiddenError } = await import('@/lib/auth/errors');
      throw new ForbiddenError();
    }
  },
}));
vi.mock('@/lib/auth/permissions', async (original) => ({
  ...(await original<typeof import('@/lib/auth/permissions')>()),
  requirePermission: async (_tenant: unknown, permission: string) => {
    const { ForbiddenError } = await import('@/lib/auth/errors');
    if (permission !== 'contacts.export' || !h.permitted) throw new ForbiddenError();
  },
}));
vi.mock('@/lib/billing/feature-gate', () => ({
  requirePlanFeature: async (_tenant: unknown, feature: string) => {
    const { PlanLimitError } = await import('@/lib/billing/entitlements');
    if (feature !== 'advanced_reports' || !h.plan) throw new PlanLimitError('Upgrade');
  },
}));
vi.mock('@/lib/inbox/masking-apply', async (original) => ({
  ...(await original<typeof import('@/lib/inbox/masking-apply')>()), resolvePhoneMask: async () => h.masked,
}));
vi.mock('@/lib/reports/message-log-request', () => ({
  listMessageLogExports: async () => [{ id: 'r1', status: 'ready' }],
  requestMessageLogExport: async (_actor: unknown, input: unknown) => {
    if (h.fail) throw h.fail;
    h.requests.push(input);
    return { id: 'r2', status: 'queued' };
  },
}));

import { AnalyticsRangeError } from '@/lib/analytics/range';
import { ReportError } from '@/lib/analytics/reports';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET, POST } from './route';

const URL_ = 'http://x/api/analytics/message-log/export';
const get = () => GET(new Request(URL_));
const post = (body: unknown = { preset: '30d' }) => POST(new Request(URL_, { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  Object.assign(h, { role: 'admin', sessions: 0, mutationOk: true, permitted: true, masked: false, plan: true, fail: null, requests: [] });
  vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
  __resetRateLimitForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/analytics/message-log/export', () => {
  it('is 404 without reading the session while the switch is off', async () => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    expect([(await get()).status, (await post()).status]).toEqual([404, 404]);
    expect(h.sessions).toBe(0);
  });

  it('queues the filters shown with 202; text only when asked for', async () => {
    const response = await post({ preset: '30d', channel: 'whatsapp', source: 'ai', status: 'read', phone: '+91 98123 45678' });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ report: { id: 'r2', status: 'queued' } });
    expect(h.requests[0]).toEqual({ range: { preset: '30d', from: null, to: null }, channel: 'whatsapp', numberId: null, source: 'ai', status: 'read',
      phone: '+91 98123 45678', includeText: false });
    expect((await post({ preset: '30d', include_text: true })).status).toBe(202);
    expect(h.requests[1]).toMatchObject({ includeText: true, phone: null });
  });

  it.each([
    ['a failed origin or CSRF check', { mutationOk: false }, 403],
    ['an agent', { role: 'agent' }, 403],
    ['a viewer', { role: 'viewer' }, 403],
    ['an admin without contacts.export', { permitted: false }, 403],
    ['masked numbers', { masked: true }, 403],
    ['a plan without advanced_reports', { plan: false }, 402],
  ])('refuses %s', async (_name, state, status) => {
    Object.assign(h, state);
    expect((await post()).status).toBe(status);
    expect(h.requests).toEqual([]);
    if (!('mutationOk' in state)) expect((await get()).status).toBe(status);
  });

  it.each([null, [], { include_text: 'yes' }, { source: 'robot' }, { status: 'gone' }, { phone: 'abc' }, { channel: 5 }])('refuses the body %j with 400', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(h.requests).toEqual([]);
  });

  it('answers 400 for a long range, and 429 for too many waiting or too many requests', async () => {
    h.fail = new AnalyticsRangeError('too long');
    expect((await post()).status).toBe(400);
    h.fail = new ReportError('too_many_pending', 429);
    expect((await post()).status).toBe(429);
    h.fail = null;
    for (let i = 0; i < 3; i++) expect((await post()).status).toBe(202);
    expect((await post()).status).toBe(429);
    expect(h.requests).toHaveLength(3);
  });

  it('lists the exports, never cached', async () => {
    const response = await get();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ exports: [{ id: 'r1', status: 'ready' }] });
  });
});
