import { describe, expect, it } from 'vitest';
import { parseShopDocument, readShopDocument } from './shop-sections';
import {
  contrastRatio, jsonbBytes, normaliseHandle, parseThemeSettings, readableOn, readThemeSettings, resolveTheme, safeHttpsUrl, SHOP_FONTS, SHOP_TEMPLATE_IDS, SHOP_TEMPLATES,
  ShopThemeError, socialName, suggestHandle, themeCssVars,
} from './shop-templates';

describe('shop templates', () => {
  it('has six templates, each with valid colors and fonts', () => {
    expect(SHOP_TEMPLATE_IDS).toEqual(['wellness', 'fashion', 'beauty', 'food', 'grocery', 'electronics']);
    for (const id of SHOP_TEMPLATE_IDS) {
      const tpl = SHOP_TEMPLATES[id];
      expect(Object.values(tpl.colors).every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
      // Text on the template's main color reads well enough (WCAG large text 3:1 is always met by black or white).
      expect(['#000000', '#ffffff']).toContain(readableOn(tpl.colors.primary));
    }
  });

  it('keeps only the fixed brand fields and validates each one', () => {
    const parsed = parseThemeSettings({
      colors: { primary: '#AABBCC', accent: '' }, font: { heading: 'elegant' }, logo: 'https://cdn.example.com/logo.png',
      banner: 'media:0b8c3c3e-8a5e-4d6c-9a52-0f6f2b1d2e3f', headline: '  Hello\u0000 shop  ', social: { instagram: 'https://instagram.com/shop' },
      css: 'body{display:none}', script: '<script>alert(1)</script>', liquid: '{{ shop.secret }}',
    });
    expect(parsed).toEqual({
      colors: { primary: '#aabbcc' }, font: { heading: 'elegant' }, logo: 'https://cdn.example.com/logo.png',
      banner: 'media:0b8c3c3e-8a5e-4d6c-9a52-0f6f2b1d2e3f', headline: 'Hello shop', subheadline: null, announcement: null,
      social: { instagram: 'https://instagram.com/shop', facebook: null, youtube: null },
    });
    expect(JSON.stringify(parsed)).not.toMatch(/script|display|secret/);
  });

  it.each([
    ['colors.primary', { colors: { primary: 'red' } }],
    ['colors.text', { colors: { text: '#fff; background:url(x)' } }],
    ['font.body', { font: { body: 'Comic Sans' } }],
    ['logo', { logo: 'javascript:alert(1)' }],
    ['logo', { logo: 'http://insecure.example.com/a.png' }],
    ['banner', { banner: 'https://user:pass@example.com/a.png' }],
    ['banner', { banner: 'data:image/png;base64,AAAA' }],
    ['social.instagram', { social: { instagram: 'https://evil.example.com/instagram.com' } }],
    ['social.youtube', { social: { youtube: 'https://youtube.com.evil.example/x' } }],
    ['headline', { headline: 'x'.repeat(81) }],
    ['announcement', { announcement: 42 }],
  ])('refuses a bad %s', (field, input) => {
    expect(() => parseThemeSettings(input)).toThrow(new ShopThemeError(field));
  });

  it('keeps a link to each newer network, and nothing about them in a shop without one', () => {
    const social = { x: 'https://x.com/shop', pinterest: 'https://in.pinterest.com/shop', linkedin: 'https://www.linkedin.com/company/shop', telegram: 'https://t.me/shop' };
    expect(parseThemeSettings({ social }).social).toEqual({ instagram: null, facebook: null, youtube: null, ...social });
    expect(resolveTheme('fashion', parseThemeSettings({ social })).social).toMatchObject(social);
    for (const [key, url] of [['x', 'https://twitter.com/shop'], ['pinterest', 'https://pin.it/shop'], ['telegram', 'https://telegram.me/shop']]) {
      expect(parseThemeSettings({ social: { [key]: url } }).social).toMatchObject({ [key]: url });
    }
    for (const empty of [{}, { x: '', pinterest: null }]) {
      expect(Object.keys(parseThemeSettings({ social: empty }).social)).toEqual(['instagram', 'facebook', 'youtube']);
    }
  });

  it.each([['x', 'x.com'], ['pinterest', 'pinterest.com'], ['linkedin', 'linkedin.com'], ['telegram', 't.me'], ['tiktok', 'tiktok.com'], ['threads', 'threads.com'], ['whatsapp', 'whatsapp.com/channel']])('refuses an address that only looks like one of %s', (key, host) => {
    for (const url of [
      `https://${host}.evil.example/shop`, `https://evil.example/${host}`, `https://not${host}/shop`, `https://${host}@evil.example/shop`, `https://user@${host}/shop`,
      `https://user:pass@${host}/shop`, `http://${host}/shop`, `javascript:alert('https://${host}/shop')`, `//${host}/shop`, `${host}/shop`,
    ]) expect(() => parseThemeSettings({ social: { [key]: url } }), url).toThrow(new ShopThemeError(`social.${key}`));
  });

  it('takes TikTok, Threads and a WhatsApp channel on their own hosts, and one free https link', () => {
    for (const [key, url] of [['tiktok', 'https://www.tiktok.com/@shop'], ['tiktok', 'https://vm.tiktok.com/Z1/'], ['threads', 'https://www.threads.net/@shop'], ['threads', 'https://threads.com/@shop'],
      ['whatsapp', 'https://whatsapp.com/channel/0029VaAbC'], ['link', 'https://linktr.ee/shop']]) {
      expect(parseThemeSettings({ social: { [key]: url } }).social).toMatchObject({ [key]: url });
    }
    // A chat or a group is not a channel.
    for (const url of ['https://whatsapp.com/', 'https://whatsapp.com/channel/', 'https://whatsapp.com/channel/a/../../send', 'https://wa.me/911234567890', 'https://chat.whatsapp.com/AbC', 'https://evil.example/channel/a']) {
      expect(() => parseThemeSettings({ social: { whatsapp: url } }), url).toThrow(new ShopThemeError('social.whatsapp'));
    }
    for (const url of ['http://linktr.ee/shop', 'javascript:alert(1)', '//linktr.ee', 'linktr.ee/shop', 'https://user@linktr.ee/', 'data:text/html,x']) {
      expect(() => parseThemeSettings({ social: { link: url } }), url).toThrow(new ShopThemeError('social.link'));
    }
  });

  it('loses only the link that is wrong when it reads, as while one is typed', () => {
    const stored = { colors: { primary: '#123456' }, font: { body: 'lora' }, design: { photos: { fit: 'whole' } }, headline: 'Hello', social: { instagram: 'https://instagram.com/shop', link: 'https:/', whatsapp: 'https://wa.me/1', tiktok: 7 } };
    expect(() => parseThemeSettings(stored)).toThrow(ShopThemeError);
    const read = readThemeSettings(stored);
    expect(read).toEqual(parseThemeSettings({ ...stored, social: { instagram: 'https://instagram.com/shop' } }));
    expect(read.colors).toEqual({ primary: '#123456' });
    expect(readThemeSettings({ ...stored, social: 'x' }).headline).toBe('Hello');
  });

  it('calls the free link by the host it leads to', () => {
    expect(socialName('link', 'https://www.blog.example/about')).toBe('blog.example');
    expect(socialName('tiktok', 'https://www.tiktok.com/@shop')).toBe('TikTok');
    expect(socialName('link')).toBe('Link');
  });

  it('keeps two more fonts of the list, and says nothing about them in a shop without', () => {
    expect(parseThemeSettings({ font: { sub: 'lora', accent: 'poppins' } }).font).toEqual({ sub: 'lora', accent: 'poppins' });
    for (const font of [{ sub: 'Comic Sans' }, { accent: 'url(x)' }, { accent: '__proto__' }]) expect(() => parseThemeSettings({ font })).toThrow(ShopThemeError);
    const theme = resolveTheme('fashion', { font: { accent: 'poppins' } });
    expect(theme.font).toEqual({ ...SHOP_TEMPLATES.fashion.font, accent: 'poppins' });
    expect(themeCssVars(theme)['--shop-font-accent']).toBe(SHOP_FONTS.poppins);
    expect(themeCssVars(theme)).not.toHaveProperty('--shop-font-sub');
  });

  it('reads stored settings leniently and falls back to the template', () => {
    expect(readThemeSettings({ colors: { primary: 'nope' } }).colors).toEqual({});
    const theme = resolveTheme('fashion', { colors: { accent: '#123456' } });
    expect(theme.colors).toEqual({ ...SHOP_TEMPLATES.fashion.colors, accent: '#123456' });
    expect(theme.font).toEqual(SHOP_TEMPLATES.fashion.font);
    expect(resolveTheme('unknown', null).template).toBe('wellness');
    const vars = themeCssVars(theme);
    expect(vars['--shop-accent']).toBe('#123456');
    expect(Object.values(vars).join(' ')).not.toMatch(/[;{}<>]/);
  });

  it('accepts only https URLs without credentials', () => {
    expect(safeHttpsUrl('https://example.com/a b.png')).toBe('https://example.com/a%20b.png');
    expect(safeHttpsUrl('ftp://example.com/a')).toBeNull();
    expect(safeHttpsUrl('https://x'.padEnd(600, 'x'))).toBeNull();
  });

  it('normalises handles and refuses reserved or malformed ones', () => {
    expect(normaliseHandle(' Kumar-Ayurveda ')).toBe('kumar-ayurveda');
    for (const bad of ['ab', '-shop', 'shop-', 'my--shop', 'admin', 'api', 'a_b', 'x'.repeat(41), 7]) expect(normaliseHandle(bad)).toBeNull();
    expect(suggestHandle("Kumar's Ayurveda & Co.")).toBe('kumar-s-ayurveda-co');
    expect(suggestHandle('')).toBe('my-shop');
  });
});

describe('theme preset accessibility', () => {
  it('keeps body text, prices and button text readable (WCAG AA, 4.5:1) in every template', () => {
    for (const id of SHOP_TEMPLATE_IDS) {
      const { colors } = SHOP_TEMPLATES[id];
      for (const [name, a, b] of [
        ['text on background', colors.text, colors.background], ['text on surface', colors.text, colors.surface],
        ['primary (prices) on background', colors.primary, colors.background], ['primary (prices) on surface', colors.primary, colors.surface],
        ['button text on primary', readableOn(colors.primary), colors.primary], ['button text on accent', readableOn(colors.accent), colors.accent],
      ] as const) expect(contrastRatio(a, b), `${id}: ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('refuses a theme that could be kept as a draft but not published, and still reads a stored one', () => {
    const long = `https://example.com/${'a'.repeat(480)}`;
    const links = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, key === 'link' ? long : undefined]));
    const fits = { logo: long, banner: long, social: links(['link']) };
    // Letters outside Latin count more than once, as they do in the database.
    expect(jsonbBytes({ a: 'शा' })).toBe(jsonbBytes({ a: 'aaaaaa' }));
    expect(() => parseShopDocument({ template: 'fashion', theme: fits })).not.toThrow();
    const design = { header: { lightLogo: long }, cart: { emptyLink: long }, tab: { picture: long } };
    const over = { ...fits, design, social: { instagram: `https://instagram.com/${'a'.repeat(470)}`, facebook: `https://facebook.com/${'a'.repeat(470)}`, x: `https://x.com/${'a'.repeat(470)}`,
      pinterest: `https://pinterest.com/${'a'.repeat(470)}`, linkedin: `https://linkedin.com/${'a'.repeat(470)}`, youtube: `https://youtube.com/${'a'.repeat(470)}`, tiktok: `https://tiktok.com/${'a'.repeat(470)}`,
      threads: `https://threads.net/${'a'.repeat(470)}`, telegram: `https://t.me/${'a'.repeat(470)}`, link: long }, headline: 'शा'.repeat(40), subheadline: 'शा'.repeat(100), announcement: 'शा'.repeat(60) };
    expect(() => parseShopDocument({ template: 'fashion', theme: over })).toThrow(expect.objectContaining({ field: 'theme' }));
    expect(readShopDocument({ template: 'fashion', theme: over }, { template: 'fashion', theme: {}, document: {} }).theme.logo).toBe(long);
  });

  it('measures contrast the WCAG way', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBe(1);
  });
});