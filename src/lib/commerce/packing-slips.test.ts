import { describe, expect, it } from 'vitest';
import { parseSlipIds, renderPackingSlipsHtml, type PackingLabels, type PackingSlip } from './packing-slips';

const labels: PackingLabels = { title: 'Packing slip', order: 'Order', date: 'Date', shipTo: 'Ship to', item: 'Item', sku: 'SKU', qty: 'Qty',
  price: 'Price', total: 'Total', note: 'Note' };
const slip: PackingSlip = {
  ref: '#12', created_at: '2026-12-01T10:00:00Z', customer: '<b>Asha</b>', address: { line1: '1 MG Road', city: 'Kochi' },
  notes: ['Ring the bell'], currency: 'INR', total_minor: 25000,
  items: [{ name: 'Oil', sku: 'OIL-1', quantity: 2, unit_price_minor: 12500, image: 'https://cdn.example.test/a.png' }],
};
const id = '11111111-1111-4111-8111-111111111111';

describe('packing slips', () => {
  it('escapes values and leaves prices out unless asked', () => {
    const plain = renderPackingSlipsHtml([slip], labels, false);
    expect(plain).toContain('&lt;b&gt;Asha&lt;/b&gt;');
    expect(plain).toContain('OIL-1');
    expect(plain).toContain('Ring the bell');
    expect(plain).not.toContain('Price');
    expect(plain).not.toContain('<script');
    expect(renderPackingSlipsHtml([slip], labels, true)).toContain('Total:');
  });

  it('takes 1 to 50 order ids', () => {
    expect(parseSlipIds(`${id},${id}`)).toEqual([id]);
    expect(() => parseSlipIds('')).toThrow();
    expect(() => parseSlipIds('nope')).toThrow();
  });
});
