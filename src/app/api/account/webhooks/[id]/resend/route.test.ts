// v1.3-o: Resend. Admins only, one job per click, nothing while the switch is off.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', ENDPOINT = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  role: 'admin', endpoint: [] as unknown[], audits: [] as unknown[][], auditFails: false, deliverable: true, limited: false, plan: true,
  claim: vi.fn<(...args: unknown[]) => Promise<string>>(),
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({ from: () => {
    const b: Record<string, unknown> = {};
    Object.assign(b, { select: () => b, eq: () => b, maybeSingle: async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null }) });
    return b;
  } }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async () => h.endpoint,
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => {
      if (h.auditFails) throw new Error('audit down');
      h.audits.push(values);
      return 1;
    },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()),
  checkRateLimit: async () => (h.limited ? { success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 } : { success: true }) }));
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: async () => {
  if (!h.plan) throw new (await import('@/lib/auth/account')).ForbiddenError('plan');
} }));
vi.mock('@/lib/webhooks/ssrf', () => ({ isDeliverableUrl: async () => h.deliverable }));
vi.mock('@/lib/webhooks/failed-payloads', () => ({ claimResendAndQueue: h.claim }));

import { POST } from './route';

const post = (body: unknown = { delivery_id: 'evt-1' }, id = ENDPOINT) =>
  POST(new Request(`http://x/api/account/webhooks/${id}/resend`, { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  Object.assign(h, { role: 'admin', endpoint: [{ url: 'https://hook.test/x', is_active: true }], audits: [], auditFails: false, deliverable: true, limited: false, plan: true });
  h.claim.mockReset().mockResolvedValue('queued');
  vi.stubEnv('API_LOGS_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('queues one delivery, audits it and answers 202', async () => {
  const res = await post();
  expect([res.status, await res.json()]).toEqual([202, { queued: true }]);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(h.claim.mock.calls).toEqual([[ACCOUNT, ENDPOINT, 'evt-1']]);
  expect(h.audits).toEqual([[ACCOUNT, USER, ENDPOINT, '{"delivery_id":"evt-1"}']]);
});

it('still answers 202 when the audit row cannot be written (the job is committed)', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  h.auditFails = true;
  expect((await post()).status).toBe(202);
  expect(errors).toHaveBeenCalledWith('[webhooks] resend audit failed for', ENDPOINT);
});

it.each([
  ['the switch is off', () => { vi.stubEnv('API_LOGS_ENABLED', ''); }, 404, undefined],
  ['the caller is an agent', () => { h.role = 'agent'; }, 403, undefined],
  ['the endpoint is unknown', () => { h.endpoint = []; }, 404, undefined],
  ['the plan has no API access', () => { h.plan = false; }, 403, undefined],
  ['the endpoint is off', () => { h.endpoint = [{ url: 'https://hook.test/x', is_active: false }]; }, 409, 'endpoint_off'],
  ['the address is private', () => { h.deliverable = false; }, 422, 'blocked_target'],
  ['the caller is over the limit', () => { h.limited = true; }, 429, undefined],
])('queues nothing when %s', async (_label, arrange, status, code) => {
  arrange();
  const res = await post();
  expect(res.status).toBe(status);
  if (code) expect((await res.json()).code).toBe(code);
  expect(h.claim).not.toHaveBeenCalled();
  expect(h.audits).toEqual([]);
});

it.each([[{}], [{ delivery_id: '' }], [{ delivery_id: 5 }], [{ delivery_id: 'x'.repeat(65) }], [null]])('refuses the body %j', async (body) => {
  expect((await post(body)).status).toBe(400);
  expect(h.claim).not.toHaveBeenCalled();
});
it('refuses a malformed endpoint id', async () => { expect((await post(undefined, 'nope')).status).toBe(400); });

it('tells a delivery already queued from one no longer stored, and audits neither', async () => {
  h.claim.mockResolvedValueOnce('already_queued');
  const again = await post();
  expect([again.status, (await again.json()).code]).toEqual([409, 'already_queued']);
  h.claim.mockResolvedValueOnce('not_found');
  expect((await post()).status).toBe(404);
  expect(h.audits).toEqual([]);
});
