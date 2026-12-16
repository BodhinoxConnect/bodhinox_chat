import { afterEach, describe, expect, it, vi } from 'vitest';

import { DORMANT_ORDER_SOURCES } from '@/lib/events/trigger-filters';
import { EXTERNAL_ORDER_SOURCES } from '@/lib/integrations/external-orders';
import { isStoreOrderSource, STORE_ORDER_SOURCES, storeOrderAdminUrl, storeOrderNumber, storeOrderTriggersOn } from './store-order';

const STORE = '22222222-2222-4222-8222-222222222222';

describe('store orders', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses one list of store sources everywhere', () => {
    expect([...STORE_ORDER_SOURCES]).toEqual([...DORMANT_ORDER_SOURCES]);
    expect([...STORE_ORDER_SOURCES]).toEqual([...EXTERNAL_ORDER_SOURCES]);
    for (const s of ['storefront', 'manual', 'whatsapp', '', null, undefined]) expect(isStoreOrderSource(s)).toBe(false);
  });

  it('gives the number the store shows, and never the store id', () => {
    expect(storeOrderNumber({ source: 'shopify', external_id: '450789469', external_number: '#1001' })).toBe('1001');
    expect(storeOrderNumber({ source: 'woocommerce', external_id: `${STORE}:77`, external_number: '2002' })).toBe('2002');
    expect(storeOrderNumber({ source: 'woocommerce', external_id: `${STORE}:77`, external_number: null })).toBe('77');
    expect(storeOrderNumber({ source: 'shopify', external_id: null })).toBeNull();
    expect(storeOrderNumber({ source: 'manual', external_id: 'abc' })).toBeNull();
  });

  it('links to the order in the store admin', () => {
    const base = { shopDomain: null, storeUrl: null };
    expect(storeOrderAdminUrl({ ...base, source: 'shopify', externalId: '450789469', shopDomain: 'demo.myshopify.com' })).toBe('https://demo.myshopify.com/admin/orders/450789469');
    for (const storeUrl of ['https://shop.example/wp/', 'https://shop.example/wp?x=1#y'])
      expect(storeOrderAdminUrl({ ...base, source: 'woocommerce', externalId: `${STORE}:77`, storeUrl })).toBe('https://shop.example/wp/wp-admin/post.php?post=77&action=edit');
  });

  it('gives no link for anything malformed or missing', () => {
    const shopify = (externalId: string | null, shopDomain: string | null) => storeOrderAdminUrl({ source: 'shopify', externalId, shopDomain, storeUrl: null });
    for (const domain of [null, 'evil.example', 'demo.myshopify.com.evil.example', 'demo.myshopify.com/x', 'a@demo.myshopify.com']) expect(shopify('1', domain), String(domain)).toBeNull();
    for (const id of [null, '', 'abc', '1/../2', '1'.repeat(21)]) expect(shopify(id, 'demo.myshopify.com'), String(id)).toBeNull();
    for (const storeUrl of [null, 'http://shop.example', 'javascript:alert(1)', 'https://u:p@shop.example', 'nope'])
      expect(storeOrderAdminUrl({ source: 'woocommerce', externalId: `${STORE}:77`, shopDomain: null, storeUrl }), String(storeUrl)).toBeNull();
    expect(storeOrderAdminUrl({ source: 'manual', externalId: '1', shopDomain: 'demo.myshopify.com', storeUrl: 'https://shop.example' })).toBeNull();
  });

  it('offers store triggers only when the public switch is exactly "true"', () => {
    for (const [value, on] of [['', false], ['1', false], ['TRUE', false], ['true', true]] as const) {
      vi.stubEnv('NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED', value);
      expect(storeOrderTriggersOn(), value).toBe(on);
    }
  });
});
