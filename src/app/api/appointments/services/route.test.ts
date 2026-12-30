import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ userId: '22222222-2222-4222-8222-222222222222', accountId: '11111111-1111-4111-8111-111111111111',
    role: 'viewer', sessionId: 's' }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => Promise<unknown>) => work({}) }));
vi.mock('@/lib/appointments/config', async (original) => ({
  ...(await original<typeof import('@/lib/appointments/config')>()),
  listServices: async () => [{ id: 's1', name: 'Call', price_minor: BigInt(50000), daily_limit: 12 }],
}));
vi.mock('@/lib/appointments/connections', () => ({ serviceIntakeForms: async () => new Map() }));

import { GET } from './route';

const body = async () => (await GET(new Request('http://x/api/appointments/services'))).json();
afterEach(() => { vi.unstubAllEnvs(); });

it('says nothing of a daily limit unless it is switched on with exactly true (backlog 330 a)', async () => {
  for (const flag of ['', 'false', '1', 'TRUE']) {
    vi.stubEnv('BOOKING_DAILY_LIMIT_ENABLED', flag);
    expect(await body()).toEqual({ services: [{ id: 's1', name: 'Call', price_minor: 50000, intake_form_id: null }] });
  }
  vi.stubEnv('BOOKING_DAILY_LIMIT_ENABLED', 'true');
  expect(await body()).toEqual({ services: [{ id: 's1', name: 'Call', price_minor: 50000, daily_limit: 12, intake_form_id: null }], daily_limit_enabled: true });
});
