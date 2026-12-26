/**
 * The languages of a shop: the one it opens in and those a buyer can change to. They are for the shop's own words (buttons, labels,
 * messages); what the seller wrote stays as it is written. Pure: the settings (shop-sections.ts), the request's language
 * (src/i18n/request.ts) and the picker in the footer use the same rules.
 */

/** Languages with every word of the shop. */
export const SHOP_LOCALES = ['en', 'hi', 'es', 'pt', 'ko'] as const;
export type ShopLocale = (typeof SHOP_LOCALES)[number];

/** Each language in its own words, for the buyer's list. */
export const SHOP_LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', hi: 'हिन्दी', es: 'Español', pt: 'Português', ko: '한국어' };

/** What a buyer picked. It holds a language code only. */
export const SHOP_LOCALE_COOKIE = 'bodhinox_shop_locale';

export const isShopLocale = (value: unknown): value is ShopLocale => typeof value === 'string' && (SHOP_LOCALES as readonly string[]).includes(value);

/** The stored list, the shop's own language first; [] when the shop chose none, null when it cannot be read. */
export function readShopLanguages(raw: unknown): ShopLocale[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > SHOP_LOCALES.length || !raw.every(isShopLocale)) return null;
  return [...new Set(raw)];
}

/** The language a visitor sees: their own pick while the shop offers it, else the shop's. null: the shop chose none. */
export const shopLocaleOf = (languages: readonly ShopLocale[] | undefined, picked: string | undefined): ShopLocale | null =>
  (languages?.find((code) => code === picked) ?? languages?.[0] ?? null);
