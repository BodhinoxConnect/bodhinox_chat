import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { statusPageHref, statusPageMode } from './config';

beforeEach(() => { vi.stubEnv('APP_URL', 'https://app.example.test'); });
afterEach(() => vi.unstubAllEnvs());
const env = (STATUS_PAGE_ENABLED?: string, STATUS_PAGE_URL?: string) => ({ STATUS_PAGE_ENABLED, STATUS_PAGE_URL });

describe('status page switch', () => {
  it('is on only for exactly "true"; off ignores the outside page', () => {
    for (const value of [undefined, '', 'TRUE', '1', 'true ', 'false']) {
      expect(statusPageMode(env(value, 'https://status.example.test'))).toBe('off');
      expect(statusPageHref(env(value, 'https://status.example.test'))).toBeNull();
    }
    expect(statusPageMode(env('true'))).toBe('in_app');
    expect(statusPageHref(env('true'))).toBe('/status');
  });
  it('uses an outside https page', () => {
    expect(statusPageMode(env('true', ' https://status.example.test/x '))).toBe('external');
    expect(statusPageHref(env('true', 'https://status.example.test/x'))).toBe('https://status.example.test/x');
  });
  it('treats an unusable address as in-app (our own address would redirect for ever)', () => {
    for (const url of ['http://status.example.test', 'https://u:p@status.example.test', 'javascript:alert(1)', 'nope', 'https://app.example.test/status'])
      expect(statusPageMode(env('true', url)), url).toBe('in_app');
  });
  it('still works without an app address', () => {
    vi.stubEnv('APP_URL', undefined); vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined);
    expect(statusPageMode(env('true', 'https://status.example.test'))).toBe('external');
  });
});
