import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserFrames, reportClientError, resetClientErrorReportsForTests } from './client-error';

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(null, { status: 204 }));
const chromeError = () => {
  const error = new TypeError('Cannot read properties of undefined (customer Priya +919876543210)');
  error.stack = [
    'TypeError: Cannot read properties of undefined (customer Priya +919876543210)',
    '    at renderRow (https://app.example.com/_next/static/chunks/app/contacts/page-abc123.js:1:2345)',
    '    at https://app.example.com/_next/static/chunks/framework-1.js:9:10',
    '    at evil (https://cdn.example.net/inject.js?token=secret:1:1)',
    '    at handler (https://app.example.com/my-booking/tok3n/page.js:1:1)',
  ].join('\n');
  return error;
};

beforeEach(() => {
  resetClientErrorReportsForTests();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', { location: { pathname: '/my-booking/AbCdEf123456' } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('[v1.1-b] browser render-error reports', () => {
  it('sends nothing unless NEXT_PUBLIC_ERROR_TRACKING_ENABLED is true', () => {
    vi.stubEnv('NEXT_PUBLIC_ERROR_TRACKING_ENABLED', '');
    reportClientError(chromeError(), 'page');
    vi.stubEnv('NEXT_PUBLIC_ERROR_TRACKING_ENABLED', 'TRUE');
    reportClientError(chromeError(), 'page');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts no message, without cookies, with the templated route and only /_next/static/ frames; at most 5 per page load', () => {
    vi.stubEnv('NEXT_PUBLIC_ERROR_TRACKING_ENABLED', 'true');
    const error = Object.assign(chromeError(), { digest: '1234567890' });
    reportClientError(error, 'global');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/ops/client-error');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', keepalive: true, headers: { 'Content-Type': 'application/json' } });
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ v: 1, boundary: 'global', name: 'TypeError', digest: '1234567890', route: '/my-booking/:id',
      frames: [{ f: '/_next/static/chunks/app/contacts/page-abc123.js', l: 1, c: 2345, fn: 'renderRow' }, { f: '/_next/static/chunks/framework-1.js', l: 9, c: 10 }] });
    expect(String(init.body)).not.toMatch(/Priya|9876543210|token|secret|AbCdEf|app\.example\.com/);
    for (let i = 0; i < 10; i += 1) reportClientError(chromeError(), 'page');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('parses Firefox / Safari frames too', () => {
    expect(browserFrames('renderRow@https://app.example.com/_next/static/chunks/a.js:3:4\n@https://other.example/x.js:1:1'))
      .toEqual([{ f: '/_next/static/chunks/a.js', l: 3, c: 4, fn: 'renderRow' }]);
  });
});
