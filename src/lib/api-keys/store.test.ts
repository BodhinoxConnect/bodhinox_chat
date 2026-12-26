// v3.2-c: which key lookup runs, and that a dead secret never comes back from it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ old: vi.fn(), v2: vi.fn(), byId: vi.fn() }));
vi.mock('@/lib/repositories/routing', () => ({ resolveApiKey: h.old, resolveApiKeyV2: h.v2, resolveApiKeyById: h.byId }));
import { findActiveKeyByHash, findActiveKeyById } from './store';

const past = () => new Date(Date.now() - 1000), future = () => new Date(Date.now() + 60_000);
const key = { id: 'k', account_id: 'a', scopes: [], revoked_at: null, expires_at: null, created_by: null };

beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true'); });
afterEach(() => vi.unstubAllEnvs());

it('switch off: only the old lookup runs', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
  h.old.mockResolvedValue(key);
  expect(await findActiveKeyByHash('h')).toMatchObject({ id: 'k', via_previous: false, previous_key_expires_at: null });
  h.old.mockResolvedValue({ ...key, expires_at: past() });
  expect(await findActiveKeyByHash('h')).toBeNull();
  expect(h.v2).not.toHaveBeenCalled();
  expect(h.byId).not.toHaveBeenCalled();
});

it('switch on: a previous secret needs a live key and time left', async () => {
  const found = async (row: object) => { h.v2.mockResolvedValue({ ...key, via_previous: true, previous_key_expires_at: future(), ...row }); return findActiveKeyByHash('h'); };
  expect(await found({})).toMatchObject({ id: 'k', via_previous: true });
  expect(await found({ previous_key_expires_at: past() })).toBeNull();
  expect(await found({ previous_key_expires_at: null })).toBeNull();
  expect(await found({ revoked_at: past() })).toBeNull();
  expect(await found({ expires_at: past() })).toBeNull();
  // The current secret does not care when the old one ends.
  expect(await found({ via_previous: false, previous_key_expires_at: past() })).toMatchObject({ via_previous: false });
  expect(h.old).not.toHaveBeenCalled();
});

it('by id: a revoked, expired or missing key is null', async () => {
  h.byId.mockResolvedValue({ ...key, expires_at: future() });
  expect(await findActiveKeyById('k')).toMatchObject({ id: 'k' });
  for (const row of [null, { ...key, revoked_at: past() }, { ...key, expires_at: past() }]) {
    h.byId.mockResolvedValue(row);
    expect(await findActiveKeyById('k')).toBeNull();
  }
});
