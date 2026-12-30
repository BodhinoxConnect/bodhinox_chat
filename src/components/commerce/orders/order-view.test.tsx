// The order screen of a connected store's order (v1.2-b): a notice and a link to the store, and nothing that changes it.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ order: null as unknown, timeline: null as unknown }));
// A static render runs no effect, so the loaded state is put in place of the first two pieces of state (order, "loading").
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    if (h.order && initial === null) {
      const order = h.order;
      h.order = null;
      return react.useState(order);
    }
    // The next state that starts as null is the timeline.
    if (h.timeline && initial === null) {
      const timeline = h.timeline;
      h.timeline = null;
      return react.useState(timeline);
    }
    return react.useState(initial === 'loading' ? 'ready' : initial);
  };
  return { ...react, useState };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/commerce/payments/customer-payments-table', () => ({ OrderPaymentsPanel: () => <i>payments-panel</i> }));
vi.mock('@/components/commerce/payments/offline-payment-dialog', () => ({ OfflinePaymentDialog: () => null }));
vi.mock('./order-fulfilment-panel', () => ({ OrderFulfilmentPanel: () => <i>shipment-panel</i> }));
vi.mock('./order-edit-panel', () => ({ OrderEditPanel: () => <i>edit-panel</i> }));

import en from '../../../../messages/en.json';
import { OrderView } from './order-view';

const base = {
  id: '33333333-3333-4333-8333-333333333333', external_id: '450789469', external_number: '#1001', status: 'paid', currency: 'INR', subtotal_minor: 50000,
  total_minor: 50000, discount_minor: 0, shipping_minor: 0, tax_minor: 0, cod_fee_minor: 0, amount_paid_minor: 50000, amount_refunded_minor: 0, refund_state: 'none',
  payment_method: 'online', paid_at: '2026-12-16T10:00:00Z', created_at: '2026-12-16T10:00:00Z', updated_at: '2026-12-16T10:00:00Z', item_count: 1,
  contact: null, conversation_id: null, tags: [], note: null, risk: { level: 'low', reasons: [] }, shipping_address: null, extras: null, customer_note: null,
  items: [{ id: 'i1', name: 'Neem soap', retailer_id: null, quantity: 2, unit_price_minor: 25000, line_total_minor: null, currency: 'INR' }],
};
const render = (over: object) => {
  h.order = { ...base, ...over };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={new Date('2026-12-16T10:00:00Z')}><OrderView orderId={base.id} /></NextIntlClientProvider>,
  );
};
const PANELS = ['payments-panel', 'shipment-panel', 'edit-panel'];

describe('OrderView', () => {
  it('shows a store order read-only, with its status there and a safe link to it', () => {
    const url = 'https://demo.myshopify.com/admin/orders/450789469';
    const html = render({ source: 'shopify', priced_at: null, read_only: true, external_status: 'partially_paid', store_url: url });
    expect(html).toContain('#1001');
    expect(html).toContain('This order comes from Shopify. Change, ship or refund it in Shopify.');
    expect(html).toContain('partially_paid');
    expect(html).toContain('Neem soap');
    expect(html.match(/<a [^>]*myshopify[^>]*>/)?.[0]).toMatch(/(?=.*target="_blank")(?=.*rel="noopener noreferrer")/);
    for (const text of [...PANELS, 'Tax invoice', 'aria-haspopup']) expect(html, text).not.toContain(text);
  });

  it('shows no link when the store is gone', () => {
    const html = render({ source: 'woocommerce', priced_at: null, read_only: true, external_status: null, store_url: null });
    expect(html).toContain('This order comes from WooCommerce.');
    expect(html).not.toContain('Open in WooCommerce');
  });

  it('keeps every control of an order of the Bodhinox shop', () => {
    const html = render({ source: 'storefront', external_id: null, external_number: null, priced_at: '2026-12-16T10:00:00Z', read_only: false, store_url: null });
    for (const text of [...PANELS, 'aria-haspopup']) expect(html, text).toContain(text);
    expect(html).not.toContain('This order comes from');
  });

  it('shows a pay-now offer while it is open, and the discount once it was paid', () => {
    const shop = { source: 'storefront', external_id: null, external_number: null, priced_at: '2026-12-16T10:00:00Z', read_only: false, store_url: null, payment_method: 'cod' };
    const offer = { status: 'sent', discount_minor: 2500, amount_minor: 47500, expires_at: '2026-12-16T16:00:00Z', settled: false, link_id: 'l1', link_status: 'created' };
    const open = render({ ...shop, status: 'confirmed', paid_at: null, amount_paid_minor: 0, prepaid_offer: offer, prepaid_discount_minor: 0 });
    expect(open).toContain('Pay-now offer of');
    expect(open).toContain('Cancel offer');
    expect(open).not.toContain('Pay-now discount');
    const paid = render({ ...shop, amount_paid_minor: 47500, prepaid_offer: { ...offer, settled: true, link_status: 'paid' }, prepaid_discount_minor: 2500 });
    expect(paid).toContain('Pay-now discount');
    expect(paid).toContain('Paid online (was cash on delivery)');
    expect(paid).not.toContain('Cancel offer');
    expect(paid).not.toContain(en.Commerce.orders.view.due);
    const ended = render({ ...shop, status: 'confirmed', paid_at: null, amount_paid_minor: 0, prepaid_offer: { ...offer, link_status: 'expired' }, prepaid_discount_minor: 0 });
    expect(ended).not.toContain('Pay-now');
  });

  it('shows the offer for as long as it keeps the goods back, says what its state is, and offers Cancel only where it works', () => {
    const shop = { source: 'storefront', external_id: null, external_number: null, priced_at: '2026-12-16T10:00:00Z', read_only: false, store_url: null, payment_method: 'cod',
      status: 'confirmed', paid_at: null, amount_paid_minor: 0, prepaid_discount_minor: 0 };
    const offer = { discount_minor: 2500, amount_minor: 47500, expires_at: '2026-12-16T16:00:00Z', settled: false, link_id: 'l1' };
    const show = (status: string, link_status: string, holds: 'open' | 'paid' | null = 'open') => render({ ...shop, prepaid_offer: { ...offer, status, link_status, holds } });
    const cases: [string, string, 'open' | 'paid', string, boolean][] = [
      ['sent', 'created', 'open', 'sent, ends', true], ['pending', 'creating', 'open', 'is waiting to be sent', false], ['pending', 'created', 'open', 'is waiting to be sent', true],
      ['pending', 'unknown', 'open', 'is waiting to be sent', false], ['outcome_unknown', 'created', 'open', 'It is not confirmed whether', true],
      ['failed', 'unknown', 'open', 'was not sent', false], ['sent', 'partially_paid', 'open', 'has paid a part', false], ['sent', 'paid', 'paid', 'is not recorded here yet', false],
    ];
    for (const [status, link, holds, text, cancel] of cases) {
      const html = show(status, link, holds);
      expect(html, `${status} ${link}`).toContain(text);
      expect(html.includes('Cancel offer'), `${status} ${link}`).toBe(cancel);
    }
    expect(show('sent', 'paid', null)).not.toContain('ay-now offer');
  });

  it('v3.1-f: warns staff about a Yes that came after the automatic cancel, and about nothing else', () => {
    const show = (kind: string, detail: string | null) => {
      h.timeline = { documents: [], messages: [], events: [{ id: 'e1', kind, detail, from_status: null, to_status: null, actor: 'customer', actor_name: null, created_at: '2026-12-16T10:00:00Z' }] };
      return render({ source: 'storefront', external_id: null, external_number: null, read_only: false, store_url: null, payment_method: 'cod', status: 'cancelled', paid_at: null, amount_paid_minor: 0 });
    };
    const banner = en.Commerce.orders.cod.lateYes;
    expect(show('cod_late_answer', 'yes')).toContain(banner);
    expect(show('cod_late_answer', 'no')).not.toContain(banner);
    expect(show('cod_unconfirmed', null)).not.toContain(banner);
  });

  it('B02 340: a cart finished in Shopify shows its payments only when money still arrived for it', () => {
    const show = (kind: string) => {
      h.timeline = { documents: [], messages: [], events: [{ id: 'e1', kind, detail: null, from_status: null, to_status: null, actor: 'system', actor_name: null, created_at: '2026-12-16T10:00:00Z' }] };
      return render({ source: 'whatsapp', external_id: null, external_number: null, read_only: false, store_url: null, status: 'new', paid_at: null, priced_at: null, amount_paid_minor: 0,
        finished_at: '2026-12-16T10:00:00Z', finished_order: null });
    };
    expect(show('finished_in_store')).not.toContain('payments-panel');
    expect(show('payment_exception')).toContain('payments-panel');
  });

  it('B02 329: names the order a possible duplicate repeats, and offers the cancel only when the server does', () => {
    const possible_duplicate = { id: '44444444-4444-4444-8444-444444444444', source: 'shopify', external_id: '450789468', external_number: '#1000' };
    const show = (over: object) => render({ source: 'shopify', read_only: true, status: 'confirmed', paid_at: null, amount_paid_minor: 0, ...over });
    const { duplicate, shopifyCancel } = en.Commerce.orders;
    const marked = show({ possible_duplicate, shopify_cancel: null });
    expect(marked).toContain(duplicate.badge);
    expect(marked).toContain(duplicate.text.replace('{ref}', '#1000'));
    expect(marked).toContain(`href="/commerce/orders/${possible_duplicate.id}"`);
    expect(marked).not.toContain(shopifyCancel.button);
    expect(show({ possible_duplicate, shopify_cancel: 'available' })).toContain(shopifyCancel.button);
    expect(show({ possible_duplicate: null, shopify_cancel: 'requested' })).toContain(shopifyCancel.requested);
    const names = show({ possible_duplicate: { ...possible_duplicate, names_only: true }, shopify_cancel: 'available' });
    expect(names).toContain(duplicate.textNames.replace('{ref}', '#1000'));
    expect(names).not.toContain(shopifyCancel.button);
    expect(show({})).not.toContain(duplicate.badge);
  });
});
