// What the admin is asked to approve in Shopify: the usual list, and write_orders only separately (B02 329 c).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', store: null as null | { shop_domain: string; scopes: string; uninstalled_at: Date | null } }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<object>()),
  requireRole: async () => ({ accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: h.role }),
}));
vi.mock('@/lib/auth/csrf', () => ({ appOrigin: () => 'https://app.example.test' }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({}) }));
vi.mock('@/lib/integrations/shopify/store', () => ({ getShopifyStore: async () => h.store }));

import { readState } from '@/lib/integrations/shopify/oauth';
import { POST } from './route';

const SHOP = 'demo.myshopify.com', USUAL = 'read_orders,read_checkouts,read_customers,read_fulfillments';
async function ask(body: object) {
  const res = await POST(new Request('https://app.example.test/x', { method: 'POST', body: JSON.stringify({ shop: SHOP, ...body }) }));
  const json = await res.json();
  if (!res.ok) return { status: res.status, error: json.error };
  const cookie = decodeURIComponent(/bx_shopify_oauth=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]);
  return { scope: new URL(json.url).searchParams.get('scope'), asked: readState('test-only-secret', cookie)!.askCancel };
}

beforeEach(() => {
  vi.stubEnv('SHOPIFY_API_KEY', 'fixture-key');
  vi.stubEnv('SHOPIFY_API_SECRET', 'test-only-secret');
  vi.stubEnv('SHOPIFY_SCOPES', '');
  vi.stubEnv('SHOPIFY_ORDER_CANCEL_ENABLED', 'true');
  h.store = { shop_domain: SHOP, scopes: 'read_orders', uninstalled_at: null };
});

describe('POST /api/integrations/shopify/install', () => {
  it('a new store and a plain reconnect are asked for the usual list', async () => {
    expect(await ask({})).toEqual({ scope: USUAL, asked: undefined });
    h.store = null;
    expect(await ask({})).toEqual({ scope: USUAL, asked: undefined });
  });

  it('the connected store is asked for write_orders when the admin wants it, and again on every reconnect once it has it', async () => {
    expect(await ask({ allow_cancel: true })).toEqual({ scope: `${USUAL},write_orders`, asked: true });
    h.store!.scopes = 'read_customers,write_orders';
    expect(await ask({})).toEqual({ scope: `${USUAL},write_orders`, asked: true });
  });

  it('another shop, or one that is not connected, is not', async () => {
    h.store = { shop_domain: 'other.myshopify.com', scopes: 'write_orders', uninstalled_at: null };
    expect(await ask({})).toEqual({ scope: USUAL, asked: undefined });
    expect(await ask({ allow_cancel: true })).toEqual({ status: 409, error: 'not_connected' });
    h.store = { shop_domain: SHOP, scopes: 'write_orders', uninstalled_at: new Date() };
    expect(await ask({ allow_cancel: true })).toEqual({ status: 409, error: 'not_connected' });
  });

  it('with the switch off nobody is asked for more, and a store that has the permission keeps it', async () => {
    vi.stubEnv('SHOPIFY_ORDER_CANCEL_ENABLED', '');
    expect(await ask({ allow_cancel: true })).toEqual({ scope: USUAL, asked: undefined });
    h.store!.scopes = 'write_orders';
    expect(await ask({})).toEqual({ scope: `${USUAL},write_orders`, asked: true });
  });
});
