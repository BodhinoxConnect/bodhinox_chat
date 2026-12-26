import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { orderTrackingToken } from './order-tracking-token';
import { previewToken, readPreviewToken } from './shop-preview-token';

describe('preview link tokens', () => {
  beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
  const account = randomUUID(), link = randomUUID();

  it('names its account and link', () => {
    expect(readPreviewToken(previewToken(account, link))).toEqual({ accountId: account, linkId: link });
  });

  it('refuses a changed token, one of another purpose and anything else', () => {
    const token = previewToken(account, link), at = 5;
    expect(readPreviewToken(token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1))).toBeNull();
    // Same ids, sealed for order tracking.
    expect(readPreviewToken(orderTrackingToken(account, link))).toBeNull();
    for (const bad of [undefined, null, 7, '', 'end', 'x'.repeat(64), `${token}A`]) expect(readPreviewToken(bad)).toBeNull();
  });
});
