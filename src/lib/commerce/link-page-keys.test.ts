// v2.4-e2: the link page's click keys are fixed shapes; anything else is refused before any lookup.
import { describe, expect, it } from 'vitest';
import { goPath, linkKey, parseTargetKey, postKey, productKey, SHOP_KEY } from './link-page-keys';

const UUID = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';

describe('link page keys', () => {
  it('derives a stable l- key of 16 hex characters from the saved address', () => {
    const key = linkKey('https://example.com/a');
    expect(key).toMatch(/^l-[0-9a-f]{16}$/);
    expect(linkKey('https://example.com/a')).toBe(key);
    expect(linkKey('https://example.com/b')).not.toBe(key);
  });

  it('accepts exactly the four forms', () => {
    expect(parseTargetKey(linkKey('https://x.test'))).toMatchObject({ kind: 'link' });
    expect(parseTargetKey(productKey(UUID))).toEqual({ kind: 'product', ref: UUID });
    expect(parseTargetKey(postKey('17900000000000001'))).toEqual({ kind: 'post', ref: '17900000000000001' });
    expect(parseTargetKey(SHOP_KEY)).toEqual({ kind: 'shop', ref: '' });
  });

  it('refuses uppercase, wrong lengths, extra characters, addresses and paths', () => {
    const bad = ['', 'l-0123456789ABCDEF', 'l-0123456789abcde', 'l-0123456789abcdef0', 'l-0123456789abcdef/', `p-${UUID.toUpperCase()}`,
      `p-${UUID}x`, 't-', 't-12a', `t-${'1'.repeat(33)}`, 'shop/', 'SHOP', 'https://evil.test', '../shop', 'l-..%2F', null, 42];
    for (const raw of bad) expect(parseTargetKey(raw), String(raw)).toBeNull();
  });

  it('builds the redirect path under the shop', () => {
    expect(goPath('veda', SHOP_KEY)).toBe('/s/veda/links/go/shop');
  });
});
