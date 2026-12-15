import { describe, expect, it } from 'vitest';
import { buildOrderDetailsInteractive } from './payload';

// Contract for Meta's order_details message (Payments API India, payment gateway Razorpay, no catalogue),
// shaped after Meta's documented example. Not verified against a live WABA (see docs/deployment/railway.md).
const importer = {
  name: 'Acme Traders',
  countryOfOrigin: 'India',
  address: { address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' },
};
const importerAddress = { address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' };
const REF = 'wp_abcdefghijklmnopqrstuvwxyz012345';

describe('[PAY-WA] order_details interactive (Meta no-catalogue Razorpay example)', () => {
  it('builds the minimal digital-goods message exactly', () => {
    const built = buildOrderDetailsInteractive({
      referenceId: REF, bodyText: 'Your order', goodsType: 'digital-goods', configurationName: 'acme-razorpay',
      items: [{ name: 'Consultation', amountMinor: 49900, quantity: 1 }],
      totals: { subtotalMinor: 49900, taxMinor: 0, shippingMinor: 0, discountMinor: 0, amountMinor: 49900 },
      expiryDescription: 'Expired', importer,
    });
    expect(built).toEqual({
      type: 'order_details',
      body: { text: 'Your order' },
      action: {
        name: 'review_and_pay',
        parameters: {
          reference_id: REF,
          type: 'digital-goods',
          payment_settings: [{
            type: 'payment_gateway',
            payment_gateway: {
              type: 'razorpay',
              configuration_name: 'acme-razorpay',
              razorpay: { receipt: REF, notes: { bodhinox_reference: REF } },
            },
          }],
          currency: 'INR',
          total_amount: { value: 49900, offset: 100 },
          order: {
            status: 'pending',
            items: [{
              name: 'Consultation', amount: { value: 49900, offset: 100 }, quantity: 1,
              country_of_origin: 'India', importer_name: 'Acme Traders', importer_address: importerAddress,
            }],
            subtotal: { value: 49900, offset: 100 },
            tax: { value: 0, offset: 100 },
          },
        },
      },
    });
    const params = (built.action as { parameters: Record<string, unknown> }).parameters;
    expect(params).not.toHaveProperty('beneficiaries');
    expect(params.order).not.toHaveProperty('catalog_id');
    expect(params.order).not.toHaveProperty('expiration');
  });

  it('adds shipping, discount, expiration and beneficiaries only when given', () => {
    const expiresAt = new Date('2027-02-01T10:00:00Z');
    const built = buildOrderDetailsInteractive({
      referenceId: REF, bodyText: 'Order 7', goodsType: 'physical-goods', configurationName: 'acme-razorpay',
      items: [{ name: 'Tea', amountMinor: 12000, quantity: 2 }],
      totals: { subtotalMinor: 24000, taxMinor: 1200, shippingMinor: 500, discountMinor: 1000, amountMinor: 24700 },
      expiresAt, expiryDescription: 'This payment request has expired.', importer,
      beneficiary: { name: 'Ravi', address_line1: '1 Park St', city: 'Kolkata', state: 'West Bengal', postal_code: '700016' },
    });
    const params = (built.action as { parameters: Record<string, unknown> }).parameters;
    expect(params.beneficiaries).toEqual([{ name: 'Ravi', address_line1: '1 Park St', city: 'Kolkata', state: 'West Bengal', country: 'India', postal_code: '700016' }]);
    expect(params.total_amount).toEqual({ value: 24700, offset: 100 });
    expect(params.order).toEqual({
      status: 'pending',
      expiration: { timestamp: String(expiresAt.getTime() / 1000), description: 'This payment request has expired.' },
      items: [{ name: 'Tea', amount: { value: 12000, offset: 100 }, quantity: 2, country_of_origin: 'India', importer_name: 'Acme Traders', importer_address: importerAddress }],
      subtotal: { value: 24000, offset: 100 },
      tax: { value: 1200, offset: 100 },
      shipping: { value: 500, offset: 100 },
      discount: { value: 1000, offset: 100 },
    });
  });
});
