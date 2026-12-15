import { describe, expect, it } from 'vitest';
import { hostAllowed, parsePageUrl, referrerHost } from './page-url';

describe('website chat page URL', () => {
  it('keeps origin and path only and lifts utm_* (cut to 200)', () => {
    const long = 'x'.repeat(300);
    const page = parsePageUrl(`https://Shop.Example.com/a/b?utm_source=google&utm_medium=cpc&utm_campaign=${long}&q=secret#frag`);
    expect(page).toEqual({ pageUrl: 'https://shop.example.com/a/b', host: 'shop.example.com',
      utm: { source: 'google', medium: 'cpc', campaign: 'x'.repeat(200), term: null, content: null } });
    expect(parsePageUrl(`https://a.com/${'p'.repeat(3000)}`)!.pageUrl).toHaveLength(2048);
  });

  it('refuses anything but http(s)', () => {
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'ftp://a.com/', 'not a url', '', 42, null])
      expect(parsePageUrl(bad), String(bad)).toBeNull();
    expect(parsePageUrl('http://a.com')!.pageUrl).toBe('http://a.com/');
  });

  it('reduces the referrer to its lower-case host', () => {
    expect(referrerHost('https://WWW.Google.com/search?q=x')).toBe('www.google.com');
    expect(referrerHost('garbage')).toBeNull();
    expect(referrerHost(undefined)).toBeNull();
  });

  it('matches allowed domains exactly or by *. for sub-domains only; an empty list allows nothing', () => {
    expect(hostAllowed('example.com', ['example.com'])).toBe(true);
    expect(hostAllowed('www.example.com', ['example.com'])).toBe(false);
    expect(hostAllowed('www.example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('a.b.example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(false);
    expect(hostAllowed('badexample.com', ['*.example.com'])).toBe(false);
    expect(hostAllowed('example.com.evil.test', ['example.com'])).toBe(false);
    expect(hostAllowed('example.com', [])).toBe(false);
  });
});
