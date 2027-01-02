// v1.3-o: the keys list tells Settings that the request log is on; off, the answer is exactly what it was.
// fix-j: the call scopes cannot be put on a new key while calling is off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inserted = vi.hoisted(() => [] as { scopes: string[] }[]);
const selected = vi.hoisted(() => [] as string[]);
const listed = vi.hoisted(() => ({ rows: [{ id: 'k' }] as object[] }));
vi.mock('@/lib/auth/account', async (original) => {
  const ctx = { accountId: 'a', userId: 'u', role: 'admin', db: { from: () => {
    const b: Record<string, unknown> = {};
    Object.assign(b, {
      select: (columns: string) => { selected.push(columns); return b; }, eq: () => b, order: async () => ({ data: listed.rows, error: null }),
      insert: (row: { scopes: string[] }) => { inserted.push(row); return b; },
      single: async () => ({ data: { id: 'k' }, error: null }),
    });
    return b;
  } } };
  return { ...(await original<object>()), getCurrentAccount: async () => ctx, requireRole: async () => ctx };
});
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/billing/feature-gate', async (original) => ({ ...(await original<object>()), requirePlanFeature: async () => {} }));

import { GET, POST } from './route';

beforeEach(() => { inserted.length = 0; selected.length = 0; listed.rows = [{ id: 'k' }]; });
afterEach(() => vi.unstubAllEnvs());

it.each([['', { keys: [{ id: 'k' }] }], ['true', { keys: [{ id: 'k' }], api_logs_enabled: true }]])(
  'lists the keys with API_LOGS_ENABLED=%j', async (value, body) => {
    vi.stubEnv('API_LOGS_ENABLED', value);
    expect(await (await GET()).json()).toEqual(body);
  });

it('says that expiry is on and sends the end of the old secret only with API_KEY_EXPIRY_ENABLED (v3.2-c)', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
  await GET();
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true');
  expect(await (await GET()).json()).toEqual({ keys: [{ id: 'k' }], api_key_expiry_enabled: true });
  expect(selected).toEqual([
    'id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at, access_level',
    'id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at, previous_key_expires_at, access_level',
  ]);
});

describe('the access level of a new key (backlog 290)', () => {
  const create = (accessLevel: unknown) => POST(new Request('http://localhost/api/account/api-keys', { method: 'POST', body: JSON.stringify({ name: 'Key', scopes: [], accessLevel }) }));
  it('switch off: a level is refused, never dropped, and the list says nothing new', async () => {
    vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', '');
    expect((await create('read')).status).toBe(400);
    expect(inserted).toEqual([]);
    expect((await create(undefined)).status).toBe(201);
    expect(inserted[0]).not.toHaveProperty('access_level');
    expect(await (await GET()).json()).toEqual({ keys: [{ id: 'k' }] });
  });
  it('switch off: a level a key has is still listed, because it still counts', async () => {
    vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', '');
    listed.rows = [{ id: 'k', access_level: 'prepare' }, { id: 'old', access_level: null }];
    expect(await (await GET()).json()).toEqual({ keys: [{ id: 'k', access_level: 'prepare' }, { id: 'old' }] });
  });
  it('switch on: stored, an unknown one refused, and the list sends the level of each key', async () => {
    vi.stubEnv('API_KEY_ACCESS_LEVELS_ENABLED', 'true');
    for (const level of ['admin', 1, '']) expect((await create(level)).status).toBe(400);
    for (const level of ['read', 'prepare', 'send', null]) expect((await create(level)).status).toBe(201);
    expect(inserted.map((row) => (row as { access_level?: string }).access_level)).toEqual(['read', 'prepare', 'send', undefined]);
    selected.length = 0;
    expect(await (await GET()).json()).toEqual({ keys: [{ id: 'k' }], api_key_levels_enabled: true });
    expect(selected).toEqual(['id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at, access_level']);
  });
});

describe('call scopes on a new key (fix-j)', () => {
  const create = (scopes: string[]) => POST(new Request('http://localhost/api/account/api-keys', { method: 'POST', body: JSON.stringify({ name: 'Key', scopes }) }));

  it('calling off: refused like an unknown scope, nothing stored; other scopes as before', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    const unknown = await (await create(['nope'])).json();
    for (const scopes of [['calls:read'], ['messages:send', 'calls:write']]) {
      const response = await create(scopes);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(unknown);
    }
    expect(inserted).toEqual([]);
    expect((await create(['messages:send'])).status).toBe(201);
    expect(inserted.map((row) => row.scopes)).toEqual([['messages:send']]);
  });
  it('calling on: accepted', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    expect((await create(['calls:read', 'calls:write'])).status).toBe(201);
    expect(inserted[0].scopes).toEqual(['calls:read', 'calls:write']);
  });
});

describe('the scopes of the public API additions (v3.2-e)', () => {
  const create = (scopes: string[]) => POST(new Request('http://localhost/api/account/api-keys', { method: 'POST', body: JSON.stringify({ name: 'Key', scopes }) }));
  const extras = ['lists:read', 'lists:write', 'media:read', 'media:write'];

  it('switch off: refused like an unknown scope, and the list says nothing new', async () => {
    vi.stubEnv('API_V1_EXTRAS_ENABLED', '');
    for (const scope of extras) expect((await create(['messages:send', scope])).status).toBe(400);
    expect(inserted).toEqual([]);
    expect(await (await GET()).json()).toEqual({ keys: [{ id: 'k' }] });
  });
  it('switch on: accepted, and the list says which scopes can be offered (the call ones follow calling)', async () => {
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect((await create(extras)).status).toBe(201);
    expect(inserted[0].scopes).toEqual(extras);
    expect((await create(['calls:read'])).status).toBe(400);
    const { offered_scopes: offered } = await (await GET()).json();
    expect(offered).toEqual(expect.arrayContaining(['contacts:write', ...extras]));
    expect(offered).not.toContain('calls:read');
  });
});

describe('the scopes of the account reports (backlog 280)', () => {
  const create = (scopes: string[]) => POST(new Request('http://localhost/api/account/api-keys', { method: 'POST', body: JSON.stringify({ name: 'Key', scopes }) }));
  const reports = ['health:read', 'charges:read', 'usage:read', 'deals:read'], extras = ['lists:read', 'media:write'];
  it.each([['', ''], ['true', ''], ['', 'true'], ['true', 'true']])('extras "%s", reports "%s": each offers only its own', async (extrasOn, reportsOn) => {
    vi.stubEnv('API_V1_EXTRAS_ENABLED', extrasOn);
    vi.stubEnv('API_V1_REPORTS_ENABLED', reportsOn);
    for (const scope of reports) expect((await create([scope])).status).toBe(reportsOn ? 201 : 400);
    for (const scope of extras) expect((await create([scope])).status).toBe(extrasOn ? 201 : 400);
    const { offered_scopes: offered } = await (await GET()).json();
    if (!extrasOn && !reportsOn) return expect(offered).toBeUndefined();
    expect(reports.every((s) => offered.includes(s))).toBe(!!reportsOn);
    expect(reports.some((s) => offered.includes(s))).toBe(!!reportsOn);
    expect(extras.some((s) => offered.includes(s))).toBe(!!extrasOn);
  });
});
