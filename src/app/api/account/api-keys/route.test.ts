// v1.3-o: the keys list tells Settings that the request log is on; off, the answer is exactly what it was.
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<object>()),
  getCurrentAccount: async () => ({ accountId: 'a', db: { from: () => {
    const b: Record<string, unknown> = {};
    Object.assign(b, { select: () => b, eq: () => b, order: async () => ({ data: [{ id: 'k' }], error: null }) });
    return b;
  } } }),
}));

import { GET } from './route';

afterEach(() => vi.unstubAllEnvs());

it.each([['', { keys: [{ id: 'k' }] }], ['true', { keys: [{ id: 'k' }], api_logs_enabled: true }]])(
  'lists the keys with API_LOGS_ENABLED=%j', async (value, body) => {
    vi.stubEnv('API_LOGS_ENABLED', value);
    expect(await (await GET()).json()).toEqual(body);
  });
