import { describe, expect, it } from 'vitest';
import { embedSnippet, MAX_ALLOWED_DOMAINS, normalizeAllowedDomains, parseAllowedDomain, webchatEnabled, webchatFlowsEnabled, webchatPopupsEnabled, WIDGET_NAME_MAX } from './config';

describe('webchatEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(webchatEnabled({ WEBCHAT_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', 'True', 'on', 'yes', ' true'])
      expect(webchatEnabled({ WEBCHAT_ENABLED: value }), String(value)).toBe(false);
  });

  it('has the fixed sizes', () => {
    expect(WIDGET_NAME_MAX).toBe(80);
    expect(MAX_ALLOWED_DOMAINS).toBe(20);
  });
});

describe('[left-e] webchatFlowsEnabled', () => {
  it('needs both switches, each exactly "true"', () => {
    expect(webchatFlowsEnabled({ WEBCHAT_ENABLED: 'true', WEBCHAT_FLOWS_ENABLED: 'true' })).toBe(true);
    expect(webchatFlowsEnabled({ WEBCHAT_FLOWS_ENABLED: 'true' })).toBe(false);
    for (const value of [undefined, '', '1', 'TRUE', 'on', ' true'])
      expect(webchatFlowsEnabled({ WEBCHAT_ENABLED: 'true', WEBCHAT_FLOWS_ENABLED: value }), String(value)).toBe(false);
  });
});

describe('[v2.2-f] webchatPopupsEnabled', () => {
  it('needs both switches, each exactly "true"', () => {
    expect(webchatPopupsEnabled({ WEBCHAT_ENABLED: 'true', WEBCHAT_POPUPS_ENABLED: 'true' })).toBe(true);
    expect(webchatPopupsEnabled({ WEBCHAT_POPUPS_ENABLED: 'true' })).toBe(false);
    for (const value of [undefined, '', '1', 'TRUE', 'on', ' true'])
      expect(webchatPopupsEnabled({ WEBCHAT_ENABLED: 'true', WEBCHAT_POPUPS_ENABLED: value }), String(value)).toBe(false);
  });
});

describe('parseAllowedDomain', () => {
  it('accepts plain host names and a leading wildcard, normalised', () => {
    expect(parseAllowedDomain('example.com')).toBe('example.com');
    expect(parseAllowedDomain('shop.example.co.in')).toBe('shop.example.co.in');
    expect(parseAllowedDomain('*.example.com')).toBe('*.example.com');
    expect(parseAllowedDomain('xn--80ak6aa92e.com')).toBe('xn--80ak6aa92e.com');
    expect(parseAllowedDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
    expect(parseAllowedDomain('  Shop.Example.COM ')).toBe('shop.example.com');
    expect(parseAllowedDomain('my-shop.example.com')).toBe('my-shop.example.com');
  });

  it('refuses schemes, paths, ports, userinfo, IPs, localhost, bare TLDs and bad wildcards', () => {
    for (const input of [
      'https://example.com', 'http://example.com', '//example.com', 'example.com/path', 'example.com?x=1', 'example.com#a',
      'example.com:8080', 'user@example.com', '192.168.1.10', '10.0.0.1', '[::1]', '::1', 'localhost', 'com', '*.com', '*',
      'ex*mple.com', 'shop.*.example.com', '**.example.com', 'a..b.com', '.example.com', 'example.com.', '-a.com', 'a-.com',
      'exämple.com', 'пример.рф', 'exa mple.com', '', '   ', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.com`,
      `${'a'.repeat(64)}.com`, 'example.c', 'example.123',
    ]) expect(parseAllowedDomain(input), input).toBeNull();
  });

  it('refuses anything that is not a string', () => {
    expect(parseAllowedDomain(42 as unknown as string)).toBeNull();
    expect(parseAllowedDomain(null as unknown as string)).toBeNull();
  });
});

describe('normalizeAllowedDomains', () => {
  it('parses and de-duplicates', () => {
    expect(normalizeAllowedDomains(['Example.com', 'example.com ', '*.example.com'])).toEqual(['example.com', '*.example.com']);
    expect(normalizeAllowedDomains([])).toEqual([]);
  });

  it('refuses more than 20 domains, bad entries and non-arrays', () => {
    const many = Array.from({ length: 21 }, (_, i) => `site${i}.example.com`);
    expect(normalizeAllowedDomains(many)).toBeNull();
    expect(normalizeAllowedDomains(many.slice(0, 20))).toHaveLength(20);
    expect(normalizeAllowedDomains(['example.com', 'https://bad.com'])).toBeNull();
    expect(normalizeAllowedDomains(['example.com', 5])).toBeNull();
    for (const input of [null, undefined, 'example.com', { 0: 'example.com' }]) expect(normalizeAllowedDomains(input)).toBeNull();
  });
});

describe('embedSnippet', () => {
  it('is the loader tag with nothing but the origin and the key', () => {
    expect(embedSnippet('https://app.example.com', 'wk_abcdefghijklmnopqrstuvwx'))
      .toBe('<script async src="https://app.example.com/widget/v1.js" data-bodhinox-widget="wk_abcdefghijklmnopqrstuvwx"></script>');
  });
});
