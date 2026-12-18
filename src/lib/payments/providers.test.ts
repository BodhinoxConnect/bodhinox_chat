import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// resolveLinkProvider (v1.5-h): the default first, then Razorpay, then PayU, among the providers the switch allows.
const h = vi.hoisted(() => ({ rows: [] as { provider: string; is_default: boolean }[], where: null as unknown }));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/billing/limits', () => ({ requireIntegrationRoom: async () => undefined }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_c: unknown, op: (tx: unknown) => unknown) => op({
    payment_providers: {
      findMany: async (args: { where: { provider: { in: string[] } } }) => {
        h.where = args.where;
        return h.rows.filter((r) => args.where.provider.in.includes(r.provider));
      },
      findFirst: async () => null,
    },
  }),
}));

import { connectedLinkProviders, loadLinkSecrets, resolveLinkProvider } from './providers';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';

beforeEach(() => { h.rows = []; delete process.env.PAYU_ENABLED; });
afterEach(() => { delete process.env.PAYU_ENABLED; });

describe('resolveLinkProvider', () => {
  it('switched off: PayU as default with Razorpay connected still gives Razorpay', async () => {
    h.rows = [{ provider: 'payu', is_default: true }, { provider: 'razorpay', is_default: false }];
    expect(await resolveLinkProvider(ACCOUNT)).toBe('razorpay');
    expect(h.where).toMatchObject({ account_id: ACCOUNT, provider: { in: ['razorpay'] } });
  });

  it('switched on: the default wins, then Razorpay, then PayU', async () => {
    process.env.PAYU_ENABLED = 'true';
    h.rows = [{ provider: 'razorpay', is_default: false }, { provider: 'payu', is_default: true }];
    expect(await resolveLinkProvider(ACCOUNT)).toBe('payu');
    h.rows = [{ provider: 'payu', is_default: false }, { provider: 'razorpay', is_default: false }];
    expect(await connectedLinkProviders(ACCOUNT)).toEqual(['razorpay', 'payu']);
    h.rows = [{ provider: 'payu', is_default: false }];
    expect(await resolveLinkProvider(ACCOUNT)).toBe('payu');
  });

  it('a link in another currency never goes to PayU: Razorpay when connected, else none', async () => {
    process.env.PAYU_ENABLED = 'true';
    h.rows = [{ provider: 'payu', is_default: true }, { provider: 'razorpay', is_default: false }];
    expect(await resolveLinkProvider(ACCOUNT, 'INR')).toBe('payu');
    expect(await resolveLinkProvider(ACCOUNT, 'USD')).toBe('razorpay');
    h.rows = [{ provider: 'payu', is_default: true }];
    expect(await resolveLinkProvider(ACCOUNT, 'USD')).toBeNull();
    h.rows = [];
    await expect(resolveLinkProvider(ACCOUNT, 'USD')).rejects.toMatchObject({ reason: 'not_connected' });
  });

  it('nothing connected (or only PayU while off) gives not_connected', async () => {
    await expect(resolveLinkProvider(ACCOUNT)).rejects.toMatchObject({ reason: 'not_connected' });
    h.rows = [{ provider: 'payu', is_default: true }];
    await expect(resolveLinkProvider(ACCOUNT)).rejects.toMatchObject({ reason: 'not_connected' });
    // And PayU's secrets are never read while switched off.
    await expect(loadLinkSecrets(ACCOUNT, 'payu')).rejects.toMatchObject({ reason: 'not_connected' });
  });
});
