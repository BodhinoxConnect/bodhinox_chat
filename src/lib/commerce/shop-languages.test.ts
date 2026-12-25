import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import hi from '../../../messages/hi.json';
import { HI_KEEP_ENGLISH } from '@/lib/i18n/coverage';
import { readShopLanguages, shopLocaleOf } from './shop-languages';

const keys = (value: unknown, path = ''): string[] => (value && typeof value === 'object'
  ? Object.entries(value).flatMap(([key, inner]) => keys(inner, `${path}.${key}`)) : [path]);

describe('the languages of a shop', () => {
  it('reads known codes once each, and refuses the rest', () => {
    expect(readShopLanguages(['hi', 'en', 'hi'])).toEqual(['hi', 'en']);
    expect(readShopLanguages(undefined)).toEqual([]);
    for (const bad of ['hi', ['../../package'], ['xx'], [1], Array(9).fill('en')]) expect(readShopLanguages(bad)).toBeNull();
  });
  it('shows the picked language only while the shop offers it', () => {
    expect(shopLocaleOf(['hi', 'en'], 'en')).toBe('en');
    expect(shopLocaleOf(['hi', 'en'], 'es')).toBe('hi');
    expect(shopLocaleOf([], 'es')).toBeNull();
    expect(shopLocaleOf(undefined, undefined)).toBeNull();
  });
  it('has every word of the shop in Hindi, but for the messages that are sent in English', () => {
    const own = new Set(keys(hi.ShopPublic, 'ShopPublic'));
    const sent = (key: string) => HI_KEEP_ENGLISH.some((part) => key === part || key.startsWith(`${part}.`));
    expect(keys(en.ShopPublic, 'ShopPublic').filter((key) => !own.has(key) && !sent(key))).toEqual([]);
  });
});
