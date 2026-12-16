// The admin routes of incoming webhook links: the switch, the role, the plan, error codes and the one-time address.
// Tenancy and the settings checks against real rows: incoming-hooks.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(), plan: vi.fn(), limit: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), renew: vi.fn(),
  receipts: vi.fn(), list: vi.fn(), validate: vi.fn(), preview: vi.fn(),
}));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), requireRole: h.requireRole }));
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: h.plan }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/integrations/incoming-hooks/job', () => ({ previewHookAction: h.preview }));
vi.mock('@/lib/integrations/incoming-hooks/store', async (original) => ({
  isUuid: (await original<typeof import('@/lib/integrations/incoming-hooks/store')>()).isUuid,
  createHook: h.create, updateHook: h.update, deleteHook: h.remove, regenerateHookToken: h.renew, listReceipts: h.receipts,
  listHooks: h.list, receiptCounts24h: async () => new Map([['h1', { done: 2 }]]), validateHookConfig: h.validate,
}));

import { HookInputError } from '@/lib/integrations/incoming-hooks/mapping';
import { GET, POST } from './route';
import { DELETE, PATCH } from './[id]/route';
import { GET as RECEIPTS } from './[id]/receipts/route';
import { POST as RENEW } from './[id]/regenerate/route';
import { POST as TEST } from './test/route';

const ID = '33333333-3333-4333-8333-333333333333';
const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' };
const req = (method: string, body?: unknown) =>
  new Request('https://crm.test/api/account/incoming-hooks', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const all = () => Promise.all([
  GET(), POST(req('POST', {})), PATCH(req('PATCH', { enabled: false }), params()), DELETE(req('DELETE'), params()),
  RECEIPTS(req('GET'), params()), RENEW(req('POST'), params()), TEST(req('POST', { config: {}, sample: {} })),
]);

beforeEach(() => {
  vi.stubEnv('INCOMING_HOOKS_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://crm.test');
  h.requireRole.mockResolvedValue(ctx);
  h.limit.mockResolvedValue({ success: true, limit: 1, remaining: 1, reset: 0 });
  h.create.mockResolvedValue({ hook: { id: 'h1', token_prefix: 'bhk_abcdefgh' }, token: 'bhk_secret' });
  h.list.mockResolvedValue([{ id: 'h1', token_prefix: 'bhk_abcdefgh' }]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('/api/account/incoming-hooks', () => {
  it('answers 404 before looking at the caller while the switch is off', async () => {
    vi.stubEnv('INCOMING_HOOKS_ENABLED', '');
    expect((await all()).map((r) => r.status)).toEqual(Array(7).fill(404));
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('needs an admin everywhere', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('Insufficient workspace role'));
    expect((await all()).map((r) => r.status)).toEqual(Array(7).fill(403));
    expect(h.requireRole.mock.calls).toEqual(Array(7).fill(['admin']));
    for (const mock of [h.create, h.update, h.remove, h.renew, h.receipts, h.list, h.validate]) expect(mock).not.toHaveBeenCalled();
  });

  it('needs the plan feature to create, turn on and renew, but not to turn off or delete', async () => {
    h.plan.mockRejectedValue(new ForbiddenError('plan'));
    expect((await POST(req('POST', {}))).status).toBe(403);
    expect((await PATCH(req('PATCH', { enabled: true }), params())).status).toBe(403);
    expect((await RENEW(req('POST'), params())).status).toBe(403);
    h.update.mockResolvedValue({ id: ID });
    h.remove.mockResolvedValue(true);
    expect((await PATCH(req('PATCH', { enabled: false }), params())).status).toBe(200);
    expect((await DELETE(req('DELETE'), params())).status).toBe(200);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.renew).not.toHaveBeenCalled();
  });

  it('returns the address once, on create and on renew, and never in the list', async () => {
    const created = await POST(req('POST', { name: 'x' }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ url: 'https://crm.test/api/hooks/in/bhk_secret' });
    h.renew.mockResolvedValue('bhk_next');
    expect(await (await RENEW(req('POST'), params())).json()).toEqual({ url: 'https://crm.test/api/hooks/in/bhk_next' });
    expect(await (await GET()).json()).toEqual({ hooks: [{ id: 'h1', token_prefix: 'bhk_abcdefgh', counts_24h: { done: 2 } }] });
  });

  it('maps refusals to their status and code, and ignores unknown settings', async () => {
    h.create.mockRejectedValueOnce(new HookInputError('hook_limit'));
    const full = await POST(req('POST', {}));
    expect([full.status, (await full.json()).code]).toEqual([409, 'hook_limit']);
    h.update.mockRejectedValueOnce(new HookInputError('template_not_found'));
    expect((await PATCH(req('PATCH', { template_name: 'x' }), params())).status).toBe(422);
    h.update.mockRejectedValueOnce(new HookInputError('invalid_mapping'));
    expect((await PATCH(req('PATCH', { mapping: {} }), params())).status).toBe(400);
    h.update.mockResolvedValueOnce(null);
    expect((await PATCH(req('PATCH', { name: 'x', token_hash: 'y', account_id: 'z' }), params())).status).toBe(404);
    expect(h.update.mock.lastCall![3]).toEqual({ name: 'x' });
    expect((await PATCH(req('PATCH', {}), params('not-an-id'))).status).toBe(404);
  });

  it('answers a dry run with the mapped values and what would happen', async () => {
    h.validate.mockResolvedValue({ mapping: { phone: 'p', name: 'n' }, default_country_code: '91', action: 'save_contact' });
    h.preview.mockResolvedValue({ would: 'save_contact', reason: null });
    const res = await TEST(req('POST', { config: {}, sample: { p: '9876543210', n: 'Asha' } }));
    expect(await res.json()).toMatchObject({ phone: '+919876543210', name: 'Asha', consent: null, would: 'save_contact', reason: null });
    for (const sample of [undefined, [], 'x', { big: 'x'.repeat(17_000) }]) {
      const bad = await TEST(req('POST', { config: {}, sample }));
      expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_sample']);
    }
  });
});
