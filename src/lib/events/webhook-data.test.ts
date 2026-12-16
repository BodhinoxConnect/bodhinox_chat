// The order webhook body: a saved Shopify or WooCommerce order keeps the shape receivers got before it was saved
// (v1.2-a); every other order's body is unchanged.
import { describe, expect, it } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { DomainEventRow } from './store';
import { webhookDataForEvent } from './webhook-data';

const A = '11111111-1111-4111-8111-111111111111', O = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333';
const STORE = '44444444-4444-4444-8444-444444444444';
const body = (order: Record<string, unknown>, type = 'order.paid', status = 'paid') => webhookDataForEvent(
  { $queryRaw: async () => [{
    id: O, source: 'storefront', external_id: null, status: 'paid', total_minor: BigInt(149950), currency: 'INR', contact_id: C, conversation_id: null,
    item_count: 3, customer_name: 'Asha Rao', customer_phone: '+919800000101', external_number: null, external_status: null, external_store_id: null,
    ...order,
  }] } as unknown as TenantTransaction,
  { id: 'e', account_id: A, type, subject_kind: 'order', subject_id: O, contact_id: C, data: { status, from_status: 'confirmed' },
    occurred_at: new Date('2026-12-16T10:00:00Z') } as unknown as DomainEventRow,
);

describe('webhookDataForEvent for orders', () => {
  it('sends a store order with the store\'s number, status word and its own id', async () => {
    expect(await body({ source: 'woocommerce', external_id: `${STORE}:5001`, external_store_id: STORE, external_number: '5001', external_status: 'processing' }))
      .toMatchObject({ order_id: O, source: 'woocommerce', external_id: '5001', order_number: '5001', status: 'processing', total_minor: 149950, item_count: 3 });
    expect(await body({ source: 'shopify', external_id: '820', external_store_id: 'demo.myshopify.com', external_number: '#1001', external_status: 'paid' }))
      .toMatchObject({ external_id: '820', order_number: '#1001', status: 'paid' });
    // A store order without its own status word falls back to ours.
    expect(await body({ source: 'shopify', external_id: '820' })).toMatchObject({ external_id: '820', order_number: null, status: 'paid' });
  });

  it('sends shipped and delivered with our status, created with the store\'s word', async () => {
    const order = { source: 'shopify', external_id: '820', external_number: '#1001', external_status: 'pending' };
    expect(await body(order, 'order.created', 'confirmed')).toMatchObject({ status: 'pending' });
    expect(await body(order, 'order.shipped', 'dispatched')).toMatchObject({ status: 'dispatched', order_number: '#1001', external_id: '820' });
    expect(await body(order, 'order.delivered', 'fulfilled')).toMatchObject({ status: 'fulfilled' });
  });

  it('leaves any other order\'s body exactly as it was', async () => {
    const before = {
      order_id: O, source: 'storefront', external_id: null, order_number: null, status: 'paid', total_minor: 149950, total: '₹1,499.50', currency: 'INR',
      item_count: 3, contact_id: C, conversation_id: null, customer_name: 'Asha Rao', customer_phone: '+919800000101',
      occurred_at: '2026-12-16T10:00:00.000Z', from_status: 'confirmed',
    };
    expect(JSON.stringify(await body({}))).toBe(JSON.stringify(before));
    expect(JSON.stringify(await body({ external_number: 'x', external_status: 'y', external_store_id: 'z' }))).toBe(JSON.stringify(before));
    expect(await body({ source: 'whatsapp' })).toEqual({ ...before, source: 'whatsapp_cart' });
  });
});
