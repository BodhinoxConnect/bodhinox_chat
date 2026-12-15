// v1.2-w4: the frame trusts only its real parent, on an allowed domain.
import { describe, expect, it, vi } from 'vitest';
import { createParentBridge, pageUrlFor, parentOriginFromHash } from './parent-bridge';

const hash = (origin: string) => `#o=${encodeURIComponent(origin)}`;

describe('parentOriginFromHash', () => {
  it('accepts a bare http(s) origin on the allowed domains', () => {
    expect(parentOriginFromHash(hash('https://shop.example.com'), ['shop.example.com'])).toBe('https://shop.example.com');
    expect(parentOriginFromHash(hash('http://shop.example.com'), ['shop.example.com'])).toBe('http://shop.example.com');
    expect(parentOriginFromHash(hash('https://a.example.org'), ['*.example.org'])).toBe('https://a.example.org');
  });

  it.each([
    ['the apex of a wildcard', hash('https://example.org'), ['*.example.org']],
    ['another domain', hash('https://evil.test'), ['shop.example.com']],
    ['a non-default port', hash('https://shop.example.com:8443'), ['shop.example.com']],
    ['a path', hash('https://shop.example.com/x'), ['shop.example.com']],
    ['javascript:', hash('javascript:alert(1)'), ['shop.example.com']],
    ['null', hash('null'), ['shop.example.com']],
    ['no fragment', '', ['shop.example.com']],
    ['an empty list', hash('https://shop.example.com'), []],
    ['bad escapes', '#o=%E0%A4%A', ['shop.example.com']],
  ])('refuses %s', (_label, value, domains) => {
    expect(parentOriginFromHash(value as string, domains as string[])).toBeNull();
  });
});

describe('createParentBridge', () => {
  it('posts with the parent origin as targetOrigin and reads only the parent with that origin', () => {
    const parent = { postMessage: vi.fn() };
    const listeners: ((e: MessageEvent) => void)[] = [];
    const win = { parent, addEventListener: (_: string, fn: (e: MessageEvent) => void) => listeners.push(fn), removeEventListener: vi.fn() } as unknown as Window;
    const bridge = createParentBridge(win, 'https://shop.example.com');
    bridge.post({ type: 'unread', count: 2 });
    expect(parent.postMessage).toHaveBeenCalledWith({ source: 'bodhinox-chat', v: 1, type: 'unread', count: 2 }, 'https://shop.example.com');
    const handler = vi.fn();
    bridge.listen(handler);
    const data = { source: 'bodhinox-chat', v: 1, type: 'visibility', open: true };
    listeners[0]({ source: parent, origin: 'https://evil.test', data } as unknown as MessageEvent);
    listeners[0]({ source: {}, origin: 'https://shop.example.com', data } as unknown as MessageEvent);
    listeners[0]({ source: parent, origin: 'https://shop.example.com', data: { ...data, open: 'x' } } as unknown as MessageEvent);
    expect(handler).not.toHaveBeenCalled();
    listeners[0]({ source: parent, origin: 'https://shop.example.com', data } as unknown as MessageEvent);
    expect(handler).toHaveBeenCalledWith(data);
  });
});

describe('pageUrlFor', () => {
  it('rebuilds origin + path + utm query only', () => {
    expect(pageUrlFor('https://shop.example.com', { source: 'bodhinox-chat', v: 1, type: 'init', path: '/p', referrer: null, mobile: false,
      utm: { source: 'g', medium: null, campaign: 'c d', term: null, content: null } }))
      .toBe('https://shop.example.com/p?utm_source=g&utm_campaign=c+d');
  });
});
