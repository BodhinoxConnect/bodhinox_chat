import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  previous: null as { shop: string; accessToken: string } | null,
  expiring: false,
  exchanged: vi.fn(),
  saved: vi.fn(),
  loadFails: false,
  saveError: null as Error | null,
  revokeAccess: vi.fn(),
  registerWebhooks: vi.fn(async () => ({ failed: [] as string[] })),
}));

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: 'state-cookie' }) }) }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: '11111111-1111-4111-8111-111111111111', userId: 'u1', role: 'admin' }),
}));
vi.mock('@/lib/auth/csrf', () => ({ appOrigin: () => 'https://app.example.test' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/integrations/shopify/config', () => ({
  shopifyConfig: () => ({ apiKey: 'k', apiSecret: 's', scopes: ['read_orders'] }),
  scopesSatisfied: () => true,
  shopifyExpiringTokensEnabled: () => h.expiring,
}));
vi.mock('@/lib/integrations/shopify/admin-api', () => ({
  revokeAccess: async (input: { shop: string }) => {
    h.calls.push(`revoke:${input.shop}`);
    h.revokeAccess(input);
    return true;
  },
  registerWebhooks: h.registerWebhooks,
}));
vi.mock('@/lib/integrations/shopify/oauth', async (orig) => ({
  ...(await orig<typeof import('@/lib/integrations/shopify/oauth')>()),
  verifyCallback: () => ({ shop: 'new-shop.myshopify.com', code: 'code' }),
  exchangeCode: async (input: { expiring?: boolean }) => {
    h.exchanged(input.expiring);
    return { accessToken: 'shpat_new', scopes: ['read_orders'], renewal: input.expiring ? RENEWAL : null };
  },
}));
vi.mock('@/lib/integrations/shopify/store', async (orig) => ({
  ...(await orig<typeof import('@/lib/integrations/shopify/store')>()),
  getShopifyStore: async () => {
    if (h.loadFails) throw new Error('db down');
    return h.previous && { shop_domain: h.previous.shop, uninstalled_at: null };
  },
  loadShopifyToken: async () => {
    if (h.previous) h.calls.push(`token:${h.previous.shop}`);
    return h.previous;
  },
  saveShopifyStore: async (_tx: unknown, _account: string, input: { renewal: unknown }) => {
    h.calls.push('save');
    h.saved(input.renewal);
    if (h.saveError) throw h.saveError;
    return {};
  },
}));

const RENEWAL = { refreshToken: 'test-refresh', accessExpiresAt: new Date(1), refreshExpiresAt: new Date(2) };

import { ShopifyStoreError } from '@/lib/integrations/shopify/store';
import { GET } from './route';

const run = async () => {
  const res = await GET(new Request('https://app.example.test/api/integrations/shopify/callback?shop=new-shop.myshopify.com'));
  return new URL(res.headers.get('location')!).searchParams.get('shopify');
};
const OLD = { shop: 'old-shop.myshopify.com', accessToken: 'shpat_old' };

beforeEach(() => {
  vi.clearAllMocks();
  h.calls = [];
  h.previous = null;
  h.loadFails = false;
  h.saveError = null;
  h.expiring = false;
});

describe('Shopify OAuth callback store replacement', () => {
  it('uninstalls the replaced store only after the new store is saved', async () => {
    h.previous = OLD;
    expect(await run()).toBe('connected');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', 'save', 'revoke:old-shop.myshopify.com']);
  });

  it('keeps the working store installed when the new store is connected elsewhere, and revokes the new token', async () => {
    h.previous = OLD;
    h.saveError = new ShopifyStoreError('connected_elsewhere');
    expect(await run()).toBe('connected_elsewhere');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', 'save', 'revoke:new-shop.myshopify.com']);
    expect(h.revokeAccess).toHaveBeenCalledWith({ shop: 'new-shop.myshopify.com', accessToken: 'shpat_new' });
  });

  it('revokes the unsaved token of a new shop on any save failure and keeps the previous store', async () => {
    h.previous = OLD;
    h.saveError = new Error('unique violation');
    expect(await run()).toBe('save_failed');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', 'save', 'revoke:new-shop.myshopify.com']);
  });

  it('never revokes when a reconnect of the same shop fails to save, or when the current store cannot be read', async () => {
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    h.saveError = new Error('db error');
    expect(await run()).toBe('save_failed');
    expect(h.revokeAccess).not.toHaveBeenCalled();

    h.calls = [];
    h.loadFails = true;
    expect(await run()).toBe('save_failed');
    expect(h.calls).toEqual([]);
  });

  it('returns to Integrations, which shows the result', async () => {
    const res = await GET(new Request('https://app.example.test/api/integrations/shopify/callback?shop=new-shop.myshopify.com'));
    expect(res.headers.get('location')).toBe('https://app.example.test/settings?tab=integrations&shopify=connected');
  });

  it('asks for a token that expires only while the switch is on, and saves its renewal token', async () => {
    expect(await run()).toBe('connected');
    expect([h.exchanged.mock.calls, h.saved.mock.calls]).toEqual([[[false]], [[null]]]);
    h.expiring = true;
    expect(await run()).toBe('connected');
    expect([h.exchanged.mock.calls[1], h.saved.mock.calls[1]]).toEqual([[true], [RENEWAL]]);
  });

  it('never renews the stored access of the shop that is being connected again: the code exchange has ended it', async () => {
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    expect(await run()).toBe('connected');
    expect(h.calls).toEqual(['save']);
  });

  it('does not revoke anything on a successful reconnect of the same shop', async () => {
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    expect(await run()).toBe('connected');
    expect(h.revokeAccess).not.toHaveBeenCalled();
  });
});
