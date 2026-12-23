// v3.2-c: POST /api/account/api-keys/[id]/renew.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@/lib/auth/account';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), renew: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), requireRole: h.requireRole }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/billing/feature-gate', async (original) => ({ ...(await original<object>()), requirePlanFeature: async () => {} }));
vi.mock('@/lib/api-keys/renew', () => ({ renewApiKey: h.renew }));
import { POST } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const tenant = { accountId: 'a', userId: 'u', role: 'admin' };
const renew = (body: unknown, id = ID) => POST(
  new Request(`http://localhost/api/account/api-keys/${id}/renew`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true');
  h.requireRole.mockReset().mockResolvedValue(tenant);
  h.renew.mockReset().mockResolvedValue({ key: { id: ID, previous_key_expires_at: '2027-03-24T10:00:00.000Z' }, plaintext: 'wacrm_live_new' });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('switch off: 404 before sign-in is checked', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
  expect((await renew({ expiresInDays: 30 })).status).toBe(404);
  expect(h.requireRole).not.toHaveBeenCalled();
});

it('admins only', async () => {
  h.requireRole.mockRejectedValue(new ForbiddenError('no'));
  expect((await renew({ expiresInDays: 30 })).status).toBe(403);
  expect(h.requireRole).toHaveBeenCalledWith('admin');
  expect(h.renew).not.toHaveBeenCalled();
});

it.each([{}, { expiresInDays: 0 }, { expiresInDays: 0.5 }, { expiresInDays: -1 }, { expiresInDays: '30' }, { expiresInDays: true }, 'null', '{"expiresInDays":NaN}', '{"expiresInDays":1e999}'])(
  '400 for %j', async (body) => {
    expect((await renew(body)).status).toBe(400);
    expect(h.renew).not.toHaveBeenCalled();
  });

it.each([[30, 30], [30.9, 30], [400, 365], [null, null]])('expiresInDays %j renews for %j', async (given, days) => {
  expect((await renew({ expiresInDays: given })).status).toBe(200);
  expect(h.renew).toHaveBeenCalledWith(tenant, ID, days);
});

it('404 for a key that is not there or not active, and for a malformed id', async () => {
  expect((await renew({ expiresInDays: null }, 'nope')).status).toBe(404);
  expect(h.renew).not.toHaveBeenCalled();
  h.renew.mockResolvedValue(null);
  expect((await renew({ expiresInDays: null })).status).toBe(404);
});

it('answers with the new secret once and no hash', async () => {
  const text = await (await renew({ expiresInDays: null })).text();
  expect(JSON.parse(text)).toEqual({ key: { id: ID, previous_key_expires_at: '2027-03-24T10:00:00.000Z' }, plaintext: 'wacrm_live_new',
    previous_secret_expires_at: '2027-03-24T10:00:00.000Z' });
  expect(text).not.toContain('hash');
});

it('a failure logs nothing of the error', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  h.renew.mockRejectedValue(new Error('duplicate key deadbeef'));
  expect((await renew({ expiresInDays: null })).status).toBe(500);
  expect(JSON.stringify(log.mock.calls)).not.toContain('deadbeef');
});
