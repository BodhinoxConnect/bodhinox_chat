import { afterEach, expect, it, vi } from 'vitest';

const limiter = vi.hoisted(() => vi.fn<(key: string) => Promise<{ success: boolean }>>(async () => ({ success: true })));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: limiter,
}));
vi.mock('@/lib/repositories/memberships', () => ({ peekInvitation: vi.fn(async () => ({ ok: false, reason: 'not_found' })) }));
import { GET } from './route';

async function keyFor(realIp: string): Promise<string> {
  limiter.mockClear();
  await GET(new Request('https://app.test/x', { headers: { 'x-real-ip': realIp, 'x-forwarded-for': '198.51.100.1, 192.0.2.50' } }),
    { params: Promise.resolve({ token: 'tok' }) });
  return limiter.mock.calls[0][0];
}
afterEach(() => vi.unstubAllEnvs());

it('limits by X-Real-IP once RATE_LIMIT_REAL_IP_ENABLED is on, by the first forwarded hop until then', async () => {
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', '');
  expect([await keyFor('203.0.113.1'), await keyFor('203.0.113.2')]).toEqual(['peek:198.51.100.1', 'peek:198.51.100.1']);
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
  expect([await keyFor('203.0.113.1'), await keyFor('203.0.113.2')]).toEqual(['peek:203.0.113.1', 'peek:203.0.113.2']);
});
