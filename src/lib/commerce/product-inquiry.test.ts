import { describe, expect, it } from 'vitest';
import { parseReferredProduct, productInquiryEnabled } from './product-inquiry';

describe('productInquiryEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(productInquiryEnabled({ PRODUCT_INQUIRY_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', '1', ' true']) expect(productInquiryEnabled({ PRODUCT_INQUIRY_ENABLED: value })).toBe(false);
  });
});

describe('parseReferredProduct', () => {
  const context = (product_retailer_id: unknown) => ({ from: '15550783881', id: 'wamid.X', referred_product: { catalog_id: '194836987003835', product_retailer_id } });

  it("reads Meta's documented context, trimmed", () => {
    expect(parseReferredProduct(context('di9ozbzfi4'))).toBe('di9ozbzfi4');
    expect(parseReferredProduct(context('  SKU 1/é \n'))).toBe('SKU 1/é');
    expect(parseReferredProduct(context('x'.repeat(200)))).toHaveLength(200);
  });

  it('gives null for anything else and never throws', () => {
    for (const bad of [
      undefined, null, 'text', 7, [], [context('a')], {}, { forwarded: true }, { id: 'wamid.X' },
      { referred_product: null }, { referred_product: 'a' }, { referred_product: [] }, { referred_product: {} },
      context(undefined), context(12), context({}), context(['a']), context(''), context('   '),
      context('x'.repeat(201)), context('a\u0000b'), context('a\nb'), context('a\u007fb'),
    ]) expect(parseReferredProduct(bad)).toBeNull();
  });
});
