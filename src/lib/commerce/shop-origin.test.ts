import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertShopOrigin } from './shop-origin';

const post = (headers: Record<string, string>) => new Request('http://internal:8080/api/public/shop/x', { method: 'POST', headers });
const own = { 'x-shop-domain': 'shop.brand.com' };

describe('origin check of the anonymous shop APIs (v1.4-f)', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://app.bodhinox.test');
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('accepts only the shop’s own address there', () => {
    expect(() => assertShopOrigin(post({ ...own, origin: 'https://shop.brand.com', 'sec-fetch-site': 'same-origin' }))).not.toThrow();
    const refused: Record<string, string>[] = [{ ...own, origin: 'https://app.bodhinox.test' }, { ...own, origin: 'https://shop.other.com' },
      { ...own, origin: 'http://shop.brand.com' }, own, { ...own, origin: 'https://shop.brand.com', 'sec-fetch-site': 'cross-site' },
      { ...own, origin: 'https://shop.brand.com', 'sec-fetch-site': 'same-site' }];
    for (const headers of refused) expect(() => assertShopOrigin(post(headers)), JSON.stringify(headers)).toThrow();
  });

  it('accepts only the app’s origin on the app’s address, and always with the switch off', () => {
    expect(() => assertShopOrigin(post({ origin: 'https://app.bodhinox.test' }))).not.toThrow();
    expect(() => assertShopOrigin(post({ origin: 'https://shop.brand.com' }))).toThrow();
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    expect(() => assertShopOrigin(post({ ...own, origin: 'https://shop.brand.com' }))).toThrow();
    expect(() => assertShopOrigin(post({ ...own, origin: 'https://app.bodhinox.test' }))).not.toThrow();
  });
});
