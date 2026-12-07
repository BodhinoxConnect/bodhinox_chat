// Khaga Support error codes for page notes: names and file:line only (never message text), failed
// requests as method + route pattern + status (never a body or query), only the last 5 minutes, and
// a note takes at most the last 10.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { recentErrors, recordConsoleError, recordNetworkError, resetSupportErrors, stackSource } from './support-errors';

const UUID = '3f0c2a1e-7b4d-4c5a-9e8f-1a2b3c4d5e6f';

beforeAll(() => {
  vi.stubGlobal('window', { location: { href: 'https://app.example.com/inbox', origin: 'https://app.example.com' } });
});
afterEach(() => resetSupportErrors());

describe('support errors', () => {
  it('records a console error by name and source, never its message', () => {
    const error = new TypeError('Cannot read priya@example.com of undefined');
    recordConsoleError(error, 'https://app.example.com/_next/static/chunks/page.js?v=1:120:7');
    const [e] = recentErrors();
    expect(e).toEqual({ type: 'console', at: expect.any(String), name: 'TypeError', source: '/_next/static/chunks/page.js:120:7' });
    expect(JSON.stringify(recentErrors())).not.toContain('priya');
  });

  it('reads file:line from a stack', () => {
    const stack = 'Error: boom\n    at x (https://app.example.com/_next/static/chunks/a.js?x=1:10:5)\n    at y (https://app.example.com/b.js:2:1)';
    expect(stackSource(stack)).toBe('/_next/static/chunks/a.js:10');
    expect(stackSource(stack, 1)).toBe('/b.js:2');
    expect(stackSource('no frames')).toBeNull();
  });

  it('records failed requests as method, route pattern and status, without the query', () => {
    recordNetworkError('post', `/api/contacts/${UUID}/tags?email=priya@example.com`, 500);
    recordNetworkError('GET', 'https://cdn.other.com/x/1', 0);
    recordNetworkError('GET', '/api/ok', 200);
    expect(recentErrors()).toEqual([
      { type: 'network', at: expect.any(String), method: 'POST', route: '/api/contacts/[id]/tags', status: 500 },
      { type: 'network', at: expect.any(String), method: 'GET', route: '/[external]', status: 0 },
    ]);
  });

  it('keeps only the last 5 minutes and gives a note the last 10', () => {
    const now = Date.now();
    recordNetworkError('GET', '/api/old', 500, new Date(now - 6 * 60_000));
    for (let i = 0; i < 14; i++) recordNetworkError('GET', `/api/n${i}`, 500, new Date(now - 60_000 + i));
    const recent = recentErrors(now);
    expect(recent).toHaveLength(10);
    expect(recent[0]).toMatchObject({ route: '/api/n4' });
    expect(recent.some((e) => e.type === 'network' && e.route === '/api/old')).toBe(false);
  });
});
