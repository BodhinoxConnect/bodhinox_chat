import { describe, expect, it } from 'vitest';
import { orderBeneficiary, orderBill, type BillOrder, type OrderBill } from './order-bill';

const order = (over: Partial<BillOrder> = {}): BillOrder => ({ tax_minor: BigInt(0), shipping_minor: BigInt(0), cod_fee_minor: BigInt(0), tax_inclusive: true, ...over });
const lines = [{ name: 'Ashwagandha', unit_price_minor: BigInt(10_000), quantity: 2 }, { name: 'Triphala', unit_price_minor: BigInt(5_000), quantity: 1 }];
const total = (bill: OrderBill) => (bill.items
  ? bill.items.reduce((sum, i) => sum + i.amountMinor * i.quantity, 0) + (bill.taxMinor ?? 0) + (bill.shippingMinor ?? 0) - (bill.discountMinor ?? 0)
  : bill.amountMinor);

describe('orderBill', () => {
  it('shows the real lines when they add up', () => {
    const bill = orderBill(order({ tax_minor: 900, shipping_minor: 5_000, cod_fee_minor: 100, tax_inclusive: false }), lines, 31_000, 'Order #1');
    expect(bill).toMatchObject({ amountMinor: 31_000, taxMinor: 900, shippingMinor: 5_100, discountMinor: 0, items: [
      { name: 'Ashwagandha', amountMinor: 10_000, quantity: 2 }, { name: 'Triphala', amountMinor: 5_000, quantity: 1 }] });
    expect(total(bill)).toBe(31_000);
  });

  it('puts whatever is left (coupon, credit, points, part payment) in one discount, and adds no tax twice', () => {
    const bill = orderBill(order({ tax_minor: 3_000, shipping_minor: 5_000 }), lines, 12_345, 'Order #1');
    expect(bill).toMatchObject({ taxMinor: 0, shippingMinor: 5_000, discountMinor: 17_655 });
    expect(total(bill)).toBe(12_345);
  });

  it.each([
    ['a free gift line', [...lines, { name: 'Gift', unit_price_minor: BigInt(0), quantity: 1 }], 25_000],
    ['a nameless line', [{ name: ' ', unit_price_minor: 25_000, quantity: 1 }], 25_000],
    ['more than 50 lines', Array.from({ length: 51 }, () => ({ name: 'x', unit_price_minor: 100, quantity: 1 })), 5_100],
    ['no lines', [], 25_000],
    ['more due than the lines explain', lines, 99_999],
  ])('becomes one line for the amount due with %s', (_case, given, due) => {
    expect(orderBill(order(), given, due, 'Order #1')).toEqual({ amountMinor: due, description: 'Order #1' });
  });
});

describe('orderBeneficiary', () => {
  const address = { name: 'Meera', line1: '12 MG Road', line2: '', city: 'Bengaluru', state: 'Karnataka', postal_code: '560001', country: 'IN' };
  it('maps a complete Indian address, with the contact name as fallback', () => {
    expect(orderBeneficiary(address, null)).toEqual({ name: 'Meera', address_line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postal_code: '560001' });
    expect(orderBeneficiary({ ...address, name: '', line2: 'Flat 3' }, 'Asha')).toMatchObject({ name: 'Asha', address_line2: 'Flat 3' });
  });
  it('gives nothing for an incomplete or foreign address', () => {
    for (const bad of [null, 'x', [], { ...address, line1: '' }, { ...address, postal_code: '5600' }, { ...address, country: 'US' }, { ...address, name: '' }])
      expect(orderBeneficiary(bad, null)).toBeNull();
  });
});
