// v1.3-o: the keys list tells Settings that the request log is on; off, the answer is exactly what it was.
// fix-j: the call scopes cannot be put on a new key while calling is off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inserted = vi.hoisted(() => [] as { scopes: string[] }[]);
vi.mock('@/lib/auth/account', async (original) => {
  const ctx = { accountId: 'a', userId: 'u', role: 'admin', db: { from: () => {
    const b: Record<string, unknown> = {};
    Object.assign(b, {
      select: () => b, eq: () => b, order: async () => ({ data: [{ id: 'k' }], error: null }),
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

beforeEach(() => { inserted.length = 0; });
afterEach(() => vi.unstubAllEnvs());

it.each([['', { keys: [{ id: 'k' }] }], ['true', { keys: [{ id: 'k' }], api_logs_enabled: true }]])(
  'lists the keys with API_LOGS_ENABLED=%j', async (value, body) => {
    vi.stubEnv('API_LOGS_ENABLED', value);
    expect(await (await GET()).json()).toEqual(body);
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
