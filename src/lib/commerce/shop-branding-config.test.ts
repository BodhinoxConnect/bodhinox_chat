import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHOP_NEUTRAL_ICON, shopBranding, shopWhiteLabelEnabled } from './shop-branding-config';

const MEDIA = '3f0f6a0e-6f0a-4c52-9a55-0f6f6c7d1a11';
const of = (over: Partial<Parameters<typeof shopBranding>[0]> = {}) =>
  shopBranding({ unbranded: true, handle: 'veda', logo: `media:${MEDIA}`, logoPublic: true, ...over });

describe('shopBranding (v1.4-g)', () => {
  it('is on only for exactly true', () => {
    expect(shopWhiteLabelEnabled({ SHOP_WHITE_LABEL_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'true ']) expect(shopWhiteLabelEnabled({ SHOP_WHITE_LABEL_ENABLED: value })).toBe(false);
  });

  it('gives no icon to a branded shop', () => {
    expect(of({ unbranded: false })).toEqual({ unbranded: false, iconUrl: null });
  });

  it('uses the logo only from the shop’s own library and only when the public can load it', () => {
    expect(of()).toEqual({ unbranded: true, iconUrl: `/api/public/store/veda/media/${MEDIA}` });
    for (const over of [{ logo: 'https://cdn.example.com/logo.png' }, { logo: null }, { logoPublic: false }])
      expect(of(over)).toEqual({ unbranded: true, iconUrl: SHOP_NEUTRAL_ICON });
  });

  it('has a plain icon file that loads nothing and says nothing', () => {
    const svg = readFileSync(`public${SHOP_NEUTRAL_ICON}`, 'utf8');
    expect(svg).toMatch(/^<svg /);
    expect(svg).not.toMatch(/bodhinox|<text|<title|<script|href|url\(/i);
  });
});
