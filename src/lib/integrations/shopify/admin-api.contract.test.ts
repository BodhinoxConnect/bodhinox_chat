import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureFetch, loadProviderFixture } from '@/test/fixtures/providers';
import {
  fetchOrderRefundTotal, registerWebhooks, revokeAccess, SHOPIFY_EVENT_TOPICS, SHOPIFY_ORDER_REFUND_QUERY, SHOPIFY_UNINSTALL_MUTATION,
  SHOPIFY_WEBHOOK_CREATE_MUTATION, SHOPIFY_WEBHOOK_LIST_QUERY,
} from './admin-api';
import { exchangeCode, ShopifyOAuthError } from './oauth';

// Outbound contract for Shopify OAuth and the Admin API (design 1.4, P2):
// docs-derived responses replayed through the real client.
const fx = (name: string) => loadProviderFixture('shopify', name);
const SHOP = 'fixture-shop.myshopify.com';
const config = { apiKey: 'fixture-key', apiSecret: 'test-only-secret', scopes: ['read_orders'] };
const asFetch = (f: ReturnType<typeof fixtureFetch>) => f as unknown as typeof globalThis.fetch;

const GRAPHQL = `https://${SHOP}/admin/api/2026-10/graphql.json`;
const ADDRESS = 'https://app.example.com/api/integrations/shopify/webhooks';
const register = (f: unknown) => registerWebhooks({ shop: SHOP, accessToken: 'test-only-token', address: ADDRESS, fetchImpl: f as typeof fetch });
const created = (f: ReturnType<typeof fixtureFetch>) =>
  f.calls.map((c) => c.body as { query: string; variables: { topic: string } }).filter((b) => b.query === SHOPIFY_WEBHOOK_CREATE_MUTATION).map((b) => b.variables.topic);

afterEach(() => vi.unstubAllEnvs());

describe('[CAP-01] Shopify OAuth and Admin API contract (docs-derived)', () => {
  it('exchanges the code at the documented endpoint and reads the token and scopes', async () => {
    const f = fixtureFetch([fx('oauth-access-token')]);
    expect(await exchangeCode({ config, shop: SHOP, code: 'fixturecode123', fetchImpl: asFetch(f) }))
      .toEqual({ accessToken: '<redacted>', scopes: ['read_orders', 'read_checkouts', 'read_customers', 'read_fulfillments'], renewal: null });
    expect(f.calls[0]).toMatchObject({ method: 'POST', url: `https://${SHOP}/admin/oauth/access_token`,
      body: { client_id: 'fixture-key', client_secret: 'test-only-secret', code: 'fixturecode123' } });
  });

  it('refuses a rejected code', async () => {
    await expect(exchangeCode({ config, shop: SHOP, code: 'used', fetchImpl: asFetch(fixtureFetch([fx('oauth-access-token-invalid')])) }))
      .rejects.toBeInstanceOf(ShopifyOAuthError);
  });

  it('registers every topic as documented, all as JSON at our address', async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    const f = fixtureFetch([fx('admin-webhook-list-empty'), fx('admin-webhook-create')]);
    expect(await register(f)).toEqual({ failed: [] });
    expect(created(f)).toEqual(['ORDERS_CREATE', 'ORDERS_PAID', 'ORDERS_FULFILLED', 'ORDERS_CANCELLED', 'CHECKOUTS_CREATE', 'CHECKOUTS_UPDATE', 'APP_UNINSTALLED', 'REFUNDS_CREATE']);
    expect(f.calls[0].body).toEqual({ query: SHOPIFY_WEBHOOK_LIST_QUERY, variables: { uri: ADDRESS } });
    expect(f.calls[1].body).toEqual(fx('admin-webhook-create').request!.body);
    for (const call of f.calls) {
      expect(call).toMatchObject({ method: 'POST', url: GRAPHQL });
      expect(call.headers['x-shopify-access-token']).toBe('test-only-token');
    }
  });

  it('never subscribes a topic the shop already sends to us, and does not count one that goes to another address', async () => {
    const f = fixtureFetch([fx('admin-webhook-list'), fx('admin-webhook-create')]);
    expect(await register(f)).toEqual({ failed: [] });
    expect(created(f)).toEqual(['ORDERS_CREATE', 'ORDERS_FULFILLED', 'ORDERS_CANCELLED', 'CHECKOUTS_CREATE', 'CHECKOUTS_UPDATE', 'APP_UNINSTALLED']);
    const g = fixtureFetch([fx('admin-webhook-list'), fx('admin-webhook-create')]);
    await registerWebhooks({ shop: SHOP, accessToken: 'x', address: 'https://other.example.com/h', fetchImpl: asFetch(g) });
    expect(created(g)).toHaveLength(SHOPIFY_EVENT_TOPICS.length);
  });

  it('a refused topic counts as done only when the shop shows it subscribed after all', async () => {
    const rest = SHOPIFY_EVENT_TOPICS.slice(2).map(() => fx('admin-webhook-create'));
    const answers = [fx('admin-webhook-list-empty'), fx('admin-webhook-taken'), fx('admin-webhook-taken'), ...rest];
    // orders/create and orders/paid are refused; the list then has only orders/paid.
    expect(await register(fixtureFetch([...answers, fx('admin-webhook-list')]))).toEqual({ failed: ['orders/create'] });
    expect(await register(fixtureFetch([...answers, fx('admin-graphql-throttled')]))).toEqual({ failed: ['orders/create', 'orders/paid'] });
  });

  it('makes no subscription when the existing ones cannot be read', async () => {
    for (const name of ['admin-graphql-throttled', 'admin-graphql-order-null']) {
      const f = fixtureFetch([fx(name)]);
      expect(await register(f)).toEqual({ failed: [...SHOPIFY_EVENT_TOPICS] });
      expect(f.calls).toHaveLength(1);
    }
  });

  it('reports topics Shopify refuses, and tells an uninstall from a refused token on revoke', async () => {
    const refused = fixtureFetch([fx('admin-unauthorized')]);
    expect((await registerWebhooks({ shop: SHOP, accessToken: 'x', address: 'https://app.example.com/h', fetchImpl: asFetch(refused) })).failed).toEqual([...SHOPIFY_EVENT_TOPICS]);
    const revoke = fixtureFetch([fx('admin-revoke')]);
    expect(await revokeAccess({ shop: SHOP, accessToken: 'x', fetchImpl: asFetch(revoke) })).toBe('ok');
    expect(revoke.calls[0]).toMatchObject({ method: 'POST', url: GRAPHQL, body: { query: SHOPIFY_UNINSTALL_MUTATION } });
    expect(await revokeAccess({ shop: SHOP, accessToken: 'x', fetchImpl: asFetch(fixtureFetch([fx('admin-unauthorized')])) })).toBe('gone');
  });
});

describe('refunds (fix-g)', () => {
  const ORDER = '450789469';
  const ask = (f: unknown, over: Partial<{ shop: string; orderId: string }> = {}) =>
    fetchOrderRefundTotal({ shop: SHOP, accessToken: 'test-only-token', orderId: ORDER, fetchImpl: f as typeof fetch, ...over });
  const reply = (status: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status });

  it('subscribes refunds/create only while store orders are saved', async () => {
    const topics = async () => {
      const f = fixtureFetch([fx('admin-webhook-list-empty'), fx('admin-webhook-create')]);
      await register(f);
      return created(f);
    };
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await topics()).not.toContain('REFUNDS_CREATE');
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    expect(await topics()).toContain('REFUNDS_CREATE');
  });

  it('asks the shop for the order total as documented', async () => {
    const f = fixtureFetch([fx('admin-graphql-order-refund-partial')]);
    expect(await ask(f)).toEqual({ kind: 'ok', amount: '120.5', currency: 'INR', financialStatus: 'PARTIALLY_REFUNDED' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ method: 'POST', url: `https://${SHOP}/admin/api/2026-10/graphql.json`,
      body: { query: SHOPIFY_ORDER_REFUND_QUERY, variables: { id: `gid://shopify/Order/${ORDER}` } } });
    expect(f.calls[0].headers['x-shopify-access-token']).toBe('test-only-token');
    expect(await ask(fixtureFetch([fx('admin-graphql-order-refund-full')]))).toMatchObject({ kind: 'ok', amount: '500.0', financialStatus: 'REFUNDED' });
  });

  it('tells a missing order, a refusal and a passing problem apart', async () => {
    expect(await ask(fixtureFetch([fx('admin-graphql-order-null')]))).toEqual({ kind: 'not_found' });
    expect(await ask(reply(200, { data: { order: { id: 'x' } } }))).toEqual({ kind: 'not_found' });
    expect(await ask(fixtureFetch([fx('admin-graphql-throttled')]))).toEqual({ kind: 'retry' });
    for (const status of [429, 500, 503, 404]) expect(await ask(reply(status))).toEqual({ kind: 'retry' });
    expect(await ask(async () => { throw new Error('network'); })).toEqual({ kind: 'retry' });
    expect(await ask(async () => new Response('<html>'))).toEqual({ kind: 'retry' });
    expect(await ask(reply(200, {}))).toEqual({ kind: 'retry' });
    expect(await ask(reply(200, { errors: [{ message: 'odd' }], data: { order: null } }))).toEqual({ kind: 'retry' });
    for (const status of [401, 403]) expect(await ask(reply(status))).toEqual({ kind: 'denied' });
    expect(await ask(reply(200, { errors: [{ extensions: { code: 'ACCESS_DENIED' } }], data: { order: null } }))).toEqual({ kind: 'denied' });
  });

  it('refuses a bad order id or shop before any call', async () => {
    const f = vi.fn();
    await expect(ask(f, { orderId: '1"}' })).rejects.toThrow('Invalid Shopify order id');
    await expect(ask(f, { shop: 'evil.example.com' })).rejects.toThrow('Invalid shop domain');
    expect(f).not.toHaveBeenCalled();
  });
});
