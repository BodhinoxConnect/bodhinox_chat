import { describe, expect, it } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { instagramAccountLimit } from './account-limit';
import { isMetaThrottle } from './graph';

const meta = (code: number | null, subcode: number | null = null, httpStatus = 400) => new MetaApiError('x', { code, subcode, httpStatus });

describe('what counts as a limit of the Instagram account', () => {
  it.each([4, 17, 32, 341, 613, 80001, 80002, 80006])('code %i is a rate limit', (code) => {
    expect(instagramAccountLimit(meta(code))).toBe('rate');
    expect(isMetaThrottle(meta(code))).toBe(true);
  });
  it('HTTP 429 is a rate limit, whatever the code', () => expect(instagramAccountLimit(meta(null, null, 429))).toBe('rate'));
  it.each([[368, null], [10, 1893063]])('%i/%s is a temporary block, not an ordinary throttle', (code, subcode) => {
    expect(instagramAccountLimit(meta(code, subcode))).toBe('blocked');
    expect(isMetaThrottle(meta(code, subcode))).toBe(false);
  });
  it.each([[190, null], [102, null], [10, null], [200, null], [3, null], [551, null], [10, 2018108], [200, 1545041], [100, 33], [613, 2018338], [613, 1893016], [4, 2018354], [1, null]])(
    '%i/%s is a token, a permission or one person: no limit', (code, subcode) => expect(instagramAccountLimit(meta(code, subcode))).toBeNull());
  it('another error is no limit', () => expect(instagramAccountLimit(new Error('x'))).toBeNull());
});
