import { describe, expect, it } from 'vitest';
import { appHosts, customShopHost, hostOf, isAppHost, parseShopHostname, shopCustomDomainEnabled, shopDomainOrigin, shortShopPath } from './shop-domain-config';

const env = { APP_URL: 'https://app.bodhinox.test', NEXT_PUBLIC_APP_URL: 'https://chat.vendor.com', SHOP_APP_HOSTS: 'old.vendor.net, www.vendor.net:443 ' };
const hosts = ['chat.vendor.com', 'app.vendor.co.in'];

describe('shop address rules (v1.4-f)', () => {
  it('is on only for exactly "true"', () => {
    for (const value of [undefined, '', '1', 'TRUE', 'on']) expect(shopCustomDomainEnabled({ SHOP_CUSTOM_DOMAIN_ENABLED: value })).toBe(false);
    expect(shopCustomDomainEnabled({ SHOP_CUSTOM_DOMAIN_ENABLED: 'true' })).toBe(true);
  });

  it('accepts a name in front of a domain, and a pasted address', () => {
    for (const [raw, hostname] of [['shop.brand.com', 'shop.brand.com'], ['shop.brand.co.in', 'shop.brand.co.in'], [' https://Shop.Brand.com/ ', 'shop.brand.com'],
      ['shop.brand.com.', 'shop.brand.com'], ['xn--11b4c3d.brand.com', 'xn--11b4c3d.brand.com']])
      expect(parseShopHostname(raw, hosts), raw).toEqual({ hostname });
  });

  it('asks for a name in front of a bare domain', () => {
    for (const raw of ['brand.com', 'brand.co.in', 'https://brand.com']) expect(parseShopHostname(raw, hosts), raw).toEqual({ error: 'needs_subdomain' });
  });

  it('refuses anything that is not a plain host name, and our own and the hosting platform’s names', () => {
    for (const raw of ['', 'brand', '10.0.0.1', '1.2.3.4', '[::1]', 'shop.brand.com:8080', 'shop.brand.com/x', 'shop.brand.com?x', 'a@shop.brand.com', 'my_shop.brand.com',
      '-a.brand.com', 'shop..brand.com', 'shop.brand.com\nx', `${'a'.repeat(64)}.brand.com`, 'ftp://shop.brand.com', 'शॉप.brand.com', null, 5, {},
      'chat.vendor.com', 'shop.vendor.com', 'x.vendor.co.in', 'web.up.railway.app', 'x.railway.internal', 'a.localhost', 'a.b.local'])
      expect(parseShopHostname(raw, hosts), String(raw)).toEqual({ error: 'invalid_domain' });
  });

  it('knows the app’s own hosts', () => {
    for (const host of [null, '', 'localhost:3000', '127.0.0.1', '[::1]:3000', 'healthcheck.railway.app', 'web-1.up.railway.app', 'web.railway.internal:8080',
      'app.bodhinox.test', 'APP.bodhinox.test:443', 'chat.vendor.com.', 'old.vendor.net', 'www.vendor.net'])
      expect(isAppHost(host, env), String(host)).toBe(true);
    for (const host of ['shop.brand.com', 'x.app.bodhinox.test', 'evil-up.railway.app', 'app.bodhinox.test.evil.com', 'healthcheck.railway.app.evil.com'])
      expect(isAppHost(host, env), host).toBe(false);
    expect(hostOf('Shop.Brand.com.:443')).toBe('shop.brand.com');
  });

  it('knows the short host of the tracked links, which is then nobody’s own address', () => {
    const short = { ...env, CHAT_LINK_BASE_URL: 'https://go.short.test/' };
    expect([isAppHost('GO.short.test:443', short), isAppHost('go.short.test', env), isAppHost('x.go.short.test', short)]).toEqual([true, false, false]);
    for (const base of ['', 'go.short.test', 'https://']) expect(isAppHost('go.short.test', { ...env, CHAT_LINK_BASE_URL: base }), base).toBe(false);
    expect(parseShopHostname('links.short.in', appHosts({ CHAT_LINK_BASE_URL: 'https://go.short.in' }))).toEqual({ error: 'invalid_domain' });
  });

  it('shortens only this shop’s paths, with their query and hash', () => {
    expect([shortShopPath('/s/ayur', 'ayur'), shortShopPath('/s/ayur?a=1', 'ayur'), shortShopPath('/s/ayur/p/x?v=2#r', 'ayur'), shortShopPath('/s/ayur-other/p/x', 'ayur'),
      shortShopPath('https://x.test/s/ayur', 'ayur')]).toEqual(['/', '/?a=1', '/p/x?v=2#r', '/s/ayur-other/p/x', 'https://x.test/s/ayur']);
  });

  it('uses https in production and the app’s port locally', () => {
    expect(shopDomainOrigin('shop.brand.com', { NODE_ENV: 'production', APP_URL: 'http://localhost:3000' })).toBe('https://shop.brand.com');
    expect(shopDomainOrigin('a.localhost', { APP_URL: 'http://localhost:3100' })).toBe('http://a.localhost:3100');
  });

  it('reads the marker header only while the switch is on', () => {
    const headers = new Headers({ 'x-shop-domain': 'shop.brand.com' });
    expect(customShopHost(headers, {})).toBeNull();
    expect(customShopHost(headers, { SHOP_CUSTOM_DOMAIN_ENABLED: 'true' })).toBe('shop.brand.com');
    expect(customShopHost(new Headers({ 'x-shop-domain': 'not a host' }), { SHOP_CUSTOM_DOMAIN_ENABLED: 'true' })).toBeNull();
  });
});
