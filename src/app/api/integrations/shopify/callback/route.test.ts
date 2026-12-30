import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  previous: null as { shop: string; accessToken: string } | null,
  expiring: false,
  exchanged: vi.fn(),
  saved: vi.fn(),
  loadFails: false,
  tokenError: null as Error | null,
  /** Workspaces that have the new shop connected. */
  holders: [] as string[],
  granted: true,
  askCancel: false,
  scopes: ['read_orders'],
  revoked: 'ok',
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
  scopesSatisfied: () => h.granted,
  shopifyExpiringTokensEnabled: () => h.expiring,
  SHOPIFY_CANCEL_SCOPE: 'write_orders',
}));
vi.mock('@/lib/integrations/shopify/admin-api', () => ({
  revokeAccess: async (input: { shop: string }) => {
    h.calls.push(`revoke:${input.shop}`);
    h.revokeAccess(input);
    return h.revoked;
  },
  registerWebhooks: h.registerWebhooks,
}));
vi.mock('@/lib/integrations/shopify/oauth', async (orig) => ({
  ...(await orig<typeof import('@/lib/integrations/shopify/oauth')>()),
  verifyCallback: () => ({ shop: 'new-shop.myshopify.com', code: 'code', askCancel: h.askCancel }),
  exchangeCode: async (input: { expiring?: boolean }) => {
    h.calls.push('exchange');
    h.exchanged(input.expiring);
    return { accessToken: 'shpat_new', scopes: h.scopes, renewal: input.expiring ? RENEWAL : null };
  },
}));
vi.mock('@/lib/integrations/shopify/store', async (orig) => ({
  ...(await orig<typeof import('@/lib/integrations/shopify/store')>()),
  getShopifyStore: async () => {
    if (h.loadFails) throw new Error('db down');
    return h.previous && { shop_domain: h.previous.shop, uninstalled_at: null };
  },
  lockShopTokens: async (_tx: unknown, shop: string) => { h.calls.push(`lock:${shop}`); },
  resolveShopifyStores: async () => h.holders.map((account_id) => ({ account_id, store_id: 's', active: true })),
  loadShopifyToken: async () => {
    if (h.previous) h.calls.push(`token:${h.previous.shop}`);
    if (h.tokenError) throw h.tokenError;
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

import { ShopifyStoreError, ShopifyTokenUnavailableError } from '@/lib/integrations/shopify/store';
import { GET } from './route';

const run = async () => {
  const res = await GET(new Request('https://app.example.test/api/integrations/shopify/callback?shop=new-shop.myshopify.com'));
  return new URL(res.headers.get('location')!).searchParams.get('shopify');
};
const MINE = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const LOCK = 'lock:new-shop.myshopify.com';
const OLD = { shop: 'old-shop.myshopify.com', accessToken: 'shpat_old' };

beforeEach(() => {
  vi.clearAllMocks();
  h.calls = [];
  h.previous = null;
  h.loadFails = false;
  h.tokenError = null;
  h.holders = [];
  h.granted = true;
  h.revoked = 'ok';
  h.saveError = null;
  h.expiring = false;
  h.askCancel = false;
  h.scopes = ['read_orders'];
});

describe('Shopify OAuth callback store replacement', () => {
  it('uninstalls the replaced store only after the new store is saved', async () => {
    h.previous = OLD;
    expect(await run()).toBe('connected');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', LOCK, 'exchange', 'save', 'revoke:old-shop.myshopify.com']);
  });

  it('keeps the existing connection when a second connection is refused: no exchange and nothing uninstalled', async () => {
    h.previous = OLD;
    h.holders = [OTHER];
    expect(await run()).toBe('connected_elsewhere');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', LOCK]);
    // The other workspace got it between the check and the save.
    h.holders = [];
    h.saveError = new ShopifyStoreError('connected_elsewhere');
    h.exchanged.mockImplementationOnce(() => { h.holders = [OTHER]; });
    expect(await run()).toBe('connected_elsewhere');
    expect(h.revokeAccess).not.toHaveBeenCalled();
  });

  it('with fewer permissions than asked for: uninstalls a new shop again, and keeps one that is connected here', async () => {
    h.granted = false;
    expect(await run()).toBe('missing_scopes');
    expect(h.calls).toEqual([LOCK, 'exchange', 'revoke:new-shop.myshopify.com']);
    expect(h.registerWebhooks).not.toHaveBeenCalled();
    h.calls = [];
    h.holders = [MINE];
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    expect(await run()).toBe('missing_scopes');
    expect(h.calls).toEqual([LOCK, 'exchange', 'save']);
    // Kept, so its events are subscribed too: Shopify removed them if the app was uninstalled meanwhile.
    expect(h.registerWebhooks).toHaveBeenCalledExactlyOnceWith({
      shop: 'new-shop.myshopify.com', accessToken: 'shpat_new', address: 'https://app.example.test/api/integrations/shopify/webhooks',
    });
    h.registerWebhooks.mockResolvedValueOnce({ failed: ['orders/create'] });
    expect(await run()).toBe('missing_scopes');
  });

  it('connects the new shop although the old one refuses its access, and says that the app may be left there', async () => {
    const left = async () => new URL((await GET(new Request('https://app.example.test/x?shop=new-shop.myshopify.com'))).headers.get('location')!).search;
    h.previous = OLD;
    expect(await left()).toBe('?tab=integrations&shopify=connected');
    h.revoked = 'unclear';
    expect(await left()).toBe('?tab=integrations&shopify=connected&app_left=1');
    h.revokeAccess.mockClear();
    h.tokenError = new ShopifyTokenUnavailableError(true);
    expect(await left()).toBe('?tab=integrations&shopify=connected&app_left=1');
    expect(h.revokeAccess).not.toHaveBeenCalled();
  });

  it('revokes the unsaved token of a new shop on any save failure and keeps the previous store', async () => {
    h.previous = OLD;
    h.saveError = new Error('unique violation');
    expect(await run()).toBe('save_failed');
    expect(h.calls).toEqual(['token:old-shop.myshopify.com', LOCK, 'exchange', 'save', 'revoke:new-shop.myshopify.com']);
  });

  it('never revokes when a reconnect of the same shop fails to save, or when the current store cannot be read', async () => {
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    h.holders = [MINE];
    h.saveError = new Error('db error');
    expect(await run()).toBe('save_failed');
    expect(h.revokeAccess).not.toHaveBeenCalled();

    h.calls = [];
    h.loadFails = true;
    expect(await run()).toBe('save_failed');
    expect(h.calls).toEqual([]);
  });

  it('says when Shopify did not allow cancelling orders, and the store is connected all the same (B02 329 c)', async () => {
    h.askCancel = true;
    expect(await run()).toBe('cancel_not_allowed');
    expect(h.calls).toEqual([LOCK, 'exchange', 'save']);
    h.scopes = ['write_orders'];
    expect(await run()).toBe('connected');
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
    expect(h.calls).toEqual([LOCK, 'exchange', 'save']);
  });

  it('does not revoke anything on a successful reconnect of the same shop', async () => {
    h.previous = { shop: 'new-shop.myshopify.com', accessToken: 'shpat_current' };
    expect(await run()).toBe('connected');
    expect(h.revokeAccess).not.toHaveBeenCalled();
  });
});
