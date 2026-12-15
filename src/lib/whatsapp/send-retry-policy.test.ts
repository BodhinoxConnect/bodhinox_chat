import { describe, expect, it } from 'vitest';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from './meta-api';
import { NoNumberError } from './numbers';
import { autoRetryDelayMs, MAX_AUTO_RETRIES, retryReasonCode, transientRefusalCode } from './send-retry-policy';

const meta = (code: number, httpStatus = 400) => new MetaApiError('x', { code, httpStatus });

describe('send retry policy', () => {
  it('retries only Meta throughput limits refused with a 4xx', () => {
    for (const code of [4, 80007, 130429, 131056]) {
      expect(transientRefusalCode(meta(code))).toBe(code);
      expect(transientRefusalCode(meta(code, 429))).toBe(code);
    }
  });

  it('never retries the same codes on a 5xx (the outcome is not provably refused)', () => {
    for (const code of [4, 80007, 130429, 131056]) {
      expect(transientRefusalCode(meta(code, 500))).toBeNull();
      expect(transientRefusalCode(meta(code, 503))).toBeNull();
    }
  });

  it('never retries ambiguous, local or other refusals', () => {
    expect(transientRefusalCode(new UncertainDispatchError())).toBeNull();
    expect(transientRefusalCode(new NoNumberError('not_found'))).toBeNull();
    expect(transientRefusalCode(new TypeError('fetch failed'))).toBeNull();
    expect(transientRefusalCode(new DOMException('The operation timed out', 'TimeoutError'))).toBeNull();
    expect(transientRefusalCode(new Error('130429'))).toBeNull();
    expect(transientRefusalCode(new MetaApiError('x', { code: null, httpStatus: 400 }))).toBeNull();
    for (const code of [131026, 131047, 131031, 131048, 131042, 131049, 132000, 132001, 132015, 132016, 190, 368]) {
      expect(transientRefusalCode(meta(code)), String(code)).toBeNull();
    }
  });

  it('bounds the retries and their delays', () => {
    expect(MAX_AUTO_RETRIES).toBe(2);
    expect([1, 2, 3].map(autoRetryDelayMs)).toEqual([1500, 4000, 4000]);
    expect(retryReasonCode(130429)).toBe('meta_130429');
  });
});
