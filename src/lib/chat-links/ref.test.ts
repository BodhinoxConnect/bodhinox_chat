import { afterEach, describe, expect, it, vi } from 'vitest';

import { CHAT_LINK_MESSAGE_MAX, waMeLink } from '@/lib/whatsapp/chat-link';
import { CODE_ALPHABET, CODE_RE, PREFILL_MAX } from './config';
import { classifyDevice, pagePath, parseChatLinkRef, referrerPage, trackedUrl, withoutRef, withRef } from './ref';

afterEach(() => vi.unstubAllEnvs());

describe('the code in a message', () => {
  it.each([
    ['(ref ABC2345)', 'ABC2345'], ['(REF abc2345)', 'ABC2345'], ['(ref: ABC2345)', 'ABC2345'],
    ["Hi, I'd like to know more. (ref ABC2345) thanks", 'ABC2345'], ['(ref ABC2345) (ref XYZ2345)', 'ABC2345'],
  ])('reads %j', (text, code) => expect(parseChatLinkRef(text)).toBe(code));

  it.each(['(ref ABC234)', '(ref ABC23456)', '(ref ABI2345)', '(ref ABL2345)', '(ref ABO2345)', '(ref AB02345)', '(ref AB12345)',
    'ref ABC2345', '(ref ABC2345', '(refABC2345)', '', `${'x'.repeat(1195)}(ref ABC2345)`])('ignores %j', (text) => expect(parseChatLinkRef(text)).toBeNull());

  it('ignores a message without text', () => {
    expect(parseChatLinkRef(null)).toBeNull();
    expect(parseChatLinkRef(undefined)).toBeNull();
  });

  it('survives the trip through wa.me, also with the longest text', () => {
    expect([withoutRef('Hi (ref ABC2345)'), withoutRef('(ref ABC2345)'), withoutRef('Hi')]).toEqual(['Hi', '(ref ABC2345)', 'Hi']);
    expect(withRef('', 'ABC2345')).toBe('(ref ABC2345)');
    expect(withRef(' Hi ', 'ABC2345')).toBe('Hi (ref ABC2345)');
    const longest = withRef('न'.repeat(PREFILL_MAX), 'ABC2345');
    expect(longest.length).toBeLessThanOrEqual(CHAT_LINK_MESSAGE_MAX);
    expect(parseChatLinkRef(new URL(waMeLink('919876543210', longest)).searchParams.get('text'))).toBe('ABC2345');
  });

  it('every letter of the alphabet is a valid code letter', () => {
    for (const letter of CODE_ALPHABET) expect(CODE_RE.test(letter.repeat(7)), letter).toBe(true);
  });
});

describe('what is kept of a click', () => {
  it.each<[string | null, string]>([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1', 'mobile'],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', 'mobile'],
    ['Mozilla/5.0 (Linux; Android 9; CUBOT X19) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', 'mobile'],
    ['Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', 'tablet'],
    ['Mozilla/5.0 (iPad; CPU OS 12_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', 'tablet'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', 'desktop'],
    ['WhatsApp/2.24.1 A', 'bot'], ['facebookexternalhit/1.1', 'bot'], ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'bot'],
    ...['okhttp/4.12.0', 'Go-http-client/2.0', 'axios/1.7.2', 'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)', 'undici', 'node', 'Java/17.0.2',
      'Apache-HttpClient/4.5.14 (Java/17.0.2)', 'meta-externalagent/1.1', 'meta-externalfetcher/1.1', 'meta-webindexer/1.1', '', ' ', null].map((ua): [string | null, string] => [ua, 'bot']),
    // A browser inside an app that names the app is a person.
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 WhatsApp/24.1', 'mobile'],
    ...['okhttp/4.12.0', 'Go-http-client/2.0', 'axios/1.7.2', 'node-fetch/1.0', 'undici', 'node', 'Java/17.0.2', 'Apache-HttpClient/4.5.14'].map((name): [string, string] =>
      [`Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36 ${name}`, 'mobile']),
    ['Mozilla/5.0 (Linux; Android 14; Nodetech Java/1) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', 'mobile'], ['something', 'other'],
  ])('classifies %j as %s', (ua, device) => expect(classifyDevice(ua)).toBe(device));

  it('keeps the host and path of the page, never its query or hash', () => {
    expect(referrerPage('https://Shop.Example/menu/lunch?email=a@b.c#top')).toEqual({ host: 'shop.example', path: '/menu/lunch' });
    expect(referrerPage('https://user:secret@shop.example')).toEqual({ host: 'shop.example', path: '/' });
    expect(referrerPage(`https://shop.example/${'a'.repeat(300)}`)).toEqual({ host: 'shop.example', path: null });
    for (const bad of [null, '', 'not a url', 'javascript:alert(1)', 'android-app://com.whatsapp', `https://${'a.'.repeat(130)}example`])
      expect(referrerPage(bad), String(bad)).toEqual({ host: null, path: null });
  });
});

describe('the public address', () => {
  it('uses the short domain only when it is https', () => {
    vi.stubEnv('APP_URL', 'https://crm.test/app');
    for (const [base, url] of [['', 'https://crm.test/c/ABC2345'], ['http://go.test', 'https://crm.test/c/ABC2345'], ['nonsense', 'https://crm.test/c/ABC2345'],
      ['https://go.test/x', 'https://go.test/c/ABC2345']]) {
      vi.stubEnv('CHAT_LINK_BASE_URL', base);
      expect(trackedUrl('ABC2345')).toBe(url);
    }
  });
});

describe('the page our website button names', () => {
  it.each([['/pricing', '/pricing'], ['/', '/'], ['/shop/a%20b?x=1&email=a@b.c', '/shop/a%20b'], ['/a#top?x', '/a'],
    [`/${'x'.repeat(299)}?q`, `/${'x'.repeat(299)}`]])('keeps the path of %s', (raw, path) => { expect(pagePath(raw)).toBe(path); });

  it.each([null, '', '?x=1', 'pricing', '//evil.example', 'http://x/y', '/a\\b', '/a\nb', '/a\u0000b', `/${'x'.repeat(300)}`])(
    'refuses %j', (raw) => { expect(pagePath(raw)).toBeNull(); });
});
