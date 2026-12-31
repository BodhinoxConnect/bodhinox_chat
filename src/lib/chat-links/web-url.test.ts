// The address a web link may open (backlog 299), and the two switches in front of it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { qrWebLinksEnabled, qrWebLinksUiEnabled } from './config';
import { WEB_URL_MAX, webLinkUrl } from './web-url';

const BIDI = '\u202e', ZERO_WIDTH = '\u200b', NBSP = '\u00a0';

describe('webLinkUrl', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://crm.test');
    vi.stubEnv('CHAT_LINK_BASE_URL', 'https://go.crm.test');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['https://example.com', 'https://example.com/'],
    ['HTTPS://Shop.Example.COM/Menu?table=4&x=%20#today', 'https://shop.example.com/Menu?table=4&x=%20#today'],
    ['https://example.com:8443/a', 'https://example.com:8443/a'],
    ['https://example.com/मेनू', 'https://example.com/%E0%A4%AE%E0%A5%87%E0%A4%A8%E0%A5%82'],
    ['https://example.com/ന\u200d?q=\u200c', 'https://example.com/%E0%B4%A8%E2%80%8D?q=%E2%80%8C'],
    ['https://उदाहरण.भारत/', 'https://xn--p1b6ci4b4b3a.xn--h2brj9c/'],
    // Our own pages are fine, only our links that send on are not; another site may have a /c/ of its own.
    ['https://crm.test/s/shop/links', 'https://crm.test/s/shop/links'],
    ['https://crm.test/s/shop', 'https://crm.test/s/shop'],
    ['https://crm.test/contact', 'https://crm.test/contact'],
    ['https://example.com/c/ABC2345', 'https://example.com/c/ABC2345'],
  ])('takes %s, and what it stores passes again unchanged', (typed, stored) => {
    expect(webLinkUrl(typed)).toBe(stored);
    expect(webLinkUrl(stored)).toBe(stored);
  });

  it.each([
    undefined, null, 5, {}, '', 'example.com', '//example.com', '/c/ABC2345', 'http://example.com', 'https:example.com', 'https:/example.com', 'https:///example.com',
    'https:\\\\example.com', 'https://example.com\\@evil.test', 'javascript:alert(1)', 'data:text/html,x', 'https://', 'https://?x',
    'https://user@example.com', 'https://user:pass@example.com', 'https://:pass@example.com',
    ' https://example.com', 'https://example.com/a b', 'https://example.com/\r\nSet-Cookie: x=1', 'https://exa\tmple.com', 'https://example.com/\u0000', 'https://example.com/\u007f',
    `https://example.com/${BIDI}gnp.exe`, `https://example.com/${ZERO_WIDTH}`, `https://example.com/${NBSP}`, 'https://exa\u200dmple.com/', 'https://exa\u200cmple.com', 'https://example.com/\ud800',
  ])('refuses %j', (value) => expect(webLinkUrl(value)).toBeNull());

  it.each([
    '127.0.0.1', '8.8.8.8', '2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '127.1', '169.254.169.254', '1.2.3.4.', '[::1]', '[::ffff:127.0.0.1]', '[2606:4700::1111]', '１２７.０.０.１',
    'localhost', 'localhost.', 'LOCALHOST', 'app.localhost', 'printer.local', 'web.railway.internal', 'router.home.arpa', 'intranet', 'example.com.', 'example..com', '-a.example.com', 'example.1',
  ])('refuses the host %s', (host) => expect(webLinkUrl(`https://${host}/x`)).toBeNull());

  it.each([
    'https://crm.test/c/ABC2345', 'https://CRM.test/c/abc2345?p=/x', 'https://crm.test:443/c/ABC2345', 'https://crm.test:8443/c/ABC2345', 'https://go.crm.test/c/ABC2345',
    'https://crm.test/%63/ABC2345', 'https://crm.test//c/ABC2345', 'https://crm.test/x/../c/ABC2345', 'https://crm.test/c%2FABC2345', 'https://crm.test/%zz',
    'https://crm.test/r/abc', 'https://crm.test/s/shop/links/go/k1', 'https://crm.test/S/shop//links/go/k1', 'https://old-name.up.railway.app/c/ABC2345',
  ])('refuses our own link %s', (value) => expect(webLinkUrl(value)).toBeNull());

  it('refuses our own link also without a short address', () => {
    vi.stubEnv('CHAT_LINK_BASE_URL', '');
    expect(webLinkUrl('https://crm.test/c/ABC2345')).toBeNull();
  });

  it('counts the length as it is stored', () => {
    const base = 'https://example.com/';
    expect(webLinkUrl(base + 'a'.repeat(WEB_URL_MAX - base.length))).toHaveLength(WEB_URL_MAX);
    expect(webLinkUrl(base + 'a'.repeat(WEB_URL_MAX - base.length + 1))).toBeNull();
    // Nine characters each once written as an address.
    expect(webLinkUrl(base + 'म'.repeat(300))).toBeNull();
  });
});

describe('the web link switches', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('are on only for exactly "true", and only on top of the tracked links', () => {
    const both = { CHAT_SOURCE_TRACKING_ENABLED: 'true', QR_WEB_LINKS_ENABLED: 'true' };
    expect(qrWebLinksEnabled(both)).toBe(true);
    for (const off of [{}, { ...both, QR_WEB_LINKS_ENABLED: '1' }, { ...both, CHAT_SOURCE_TRACKING_ENABLED: '' }, { CHAT_SOURCE_TRACKING_ENABLED: 'true' }]) expect(qrWebLinksEnabled(off)).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_QR_WEB_LINKS_ENABLED', 'true');
    expect(qrWebLinksUiEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED', 'true');
    expect(qrWebLinksUiEnabled()).toBe(true);
  });
});
