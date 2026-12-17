// Every write route of an order answers 409 external_readonly for an order of a connected store (v1.2-b). That the
// libraries refuse it, and write nothing, is proven on PostgreSQL in lib/commerce/store-orders.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333', VARIANT = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({ role: 'admin', order: vi.fn(), shipment: vi.fn(), payment: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<object>()), checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/commerce/order-lifecycle', async (original) => ({
  ...(await original<object>()), recordDispatch: h.order, recordDelivery: h.order, recordFeedback: h.order, cancelAndRefund: h.order,
}));
vi.mock('@/lib/commerce/returns', async (original) => ({ ...(await original<object>()), createReturn: h.order }));
vi.mock('@/lib/commerce/order-edits', async (original) => ({ ...(await original<object>()), editOrder: h.order, previewOrderEdit: h.order }));
vi.mock('@/lib/commerce/tax-invoice-orders', async (original) => ({ ...(await original<object>()), setOrderBuyerTax: h.order, requestOrderTaxInvoice: h.order }));
vi.mock('@/lib/fulfilment/shipments', async (original) => ({ ...(await original<object>()), requestShipment: h.shipment }));
vi.mock('@/lib/payments/offline', async (original) => ({ ...(await original<object>()), recordOfflinePayment: h.payment }));

import { storeOrderReadOnly } from '@/lib/commerce/orders';
import { ShipmentError } from '@/lib/fulfilment/types';
import { OfflinePaymentError } from '@/lib/payments/offline';
import { POST as cancelRefund } from './cancel-refund/route';
import { POST as deliver } from './deliver/route';
import { POST as dispatch } from './dispatch/route';
import { POST as edit } from './edit/route';
import { POST as feedback } from './feedback/route';
import { POST as offlinePayment } from './offline-payment/route';
import { POST as createReturn } from './returns/route';
import { POST as shipment } from './shipment/route';
import { POST as taxInvoice, PUT as buyerTax } from './tax-invoice/route';

const editBody = { expected_version: 0, lines: [{ variant_id: VARIANT, qty: 1 }], reason: 'x', client_request_id: VARIANT };
type Route = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
const routes: Array<[string, Route, object]> = [
  ['dispatch', dispatch, {}], ['deliver', deliver, {}], ['feedback', feedback, { score: 5 }], ['cancel-refund', cancelRefund, {}],
  ['returns', createReturn, { items: [] }], ['edit', edit, editBody], ['edit preview', edit, { ...editBody, preview: true }],
  ['buyer tax', buyerTax, {}], ['tax invoice', taxInvoice, {}],
  ['shipment', shipment, { length_cm: 1, breadth_cm: 1, height_cm: 1, weight_grams: 1 }],
  ['offline payment', offlinePayment, { amount: '1.00', method: 'cash', client_request_id: VARIANT }],
];
const call = (route: Route, body: object) =>
  route(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: ORDER }) });

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'admin';
  h.order.mockImplementation(async () => { throw storeOrderReadOnly(); });
  h.shipment.mockImplementation(async () => { throw new ShipmentError('external_readonly'); });
  h.payment.mockImplementation(async () => { throw new OfflinePaymentError('external_readonly'); });
});

describe('order write routes on a store order', () => {
  it.each(routes)('%s answers 409 external_readonly', async (_name, route, body) => {
    const res = await call(route, body);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'external_readonly' });
  });

  it.each(routes)('%s still refuses a viewer first', async (_name, route, body) => {
    h.role = 'viewer';
    expect((await call(route, body)).status).toBe(403);
    for (const fn of [h.order, h.shipment, h.payment]) expect(fn).not.toHaveBeenCalled();
  });
});
