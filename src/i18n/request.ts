import { getRequestConfig } from 'next-intl/server';
import { cookies, headers } from 'next/headers';

import { mergeMessages, type Catalogue } from '@/lib/i18n/fallback';
import { shopLocaleOf, SHOP_LOCALE_COOKIE } from '@/lib/commerce/shop-languages';
import { deploymentLocale, intlLocale, isAppLocale, isCoreLocale, LOCALE_COOKIE, type AppLocale } from '@/lib/i18n/locales';

// Merged once per process: the English catalogue has about 20,000 strings.
const merged = new Map<AppLocale, Catalogue>();

/** Core languages are complete; an extra one shows English for what it does not translate yet. */
async function loadMessages(locale: AppLocale): Promise<Catalogue> {
  const own: Catalogue = (await import(`../../messages/${locale}.json`)).default;
  if (isCoreLocale(locale)) return own;
  const cached = merged.get(locale);
  if (cached) return cached;
  const messages = mergeMessages((await import('../../messages/en.json')).default, own);
  merged.set(locale, messages);
  return messages;
}

/** A shop's page is in the language its seller or its buyer chose. null: not a shop's page (the proxy names the shop), or none is chosen. */
async function shopLocale(picked: string | undefined): Promise<AppLocale | null> {
  const handle = (await headers()).get('x-shop-handle');
  if (!handle) return null;
  // Loaded here only: every other page has no use for the shop's code.
  const { getShopGate } = await import('@/components/shop-public/load');
  // The page itself reports a shop that cannot be read.
  const gate = await getShopGate(handle).catch(() => null);
  return shopLocaleOf(gate?.shop.languages, picked);
}

export default getRequestConfig(async () => {
  // The member's language (their own choice, else the workspace default) is
  // mirrored into a cookie by /api/account/locale; without it, the
  // deployment's NEXT_PUBLIC_APP_LOCALE, defaulting to 'en' (next-intl's
  // documented "without i18n routing" setup).
  // isAppLocale is also the allow-list for the import path in loadMessages.
  const jar = await cookies();
  const chosen = jar.get(LOCALE_COOKIE)?.value;
  const locale = await shopLocale(jar.get(SHOP_LOCALE_COOKIE)?.value) ?? (isAppLocale(chosen) ? chosen : deploymentLocale());

  let messages;
  try {
    messages = await loadMessages(locale);
  } catch {
    // Fallback to English if the dictionary for the requested locale doesn't exist yet
    messages = (await import(`../../messages/en.json`)).default;
  }

  // useLocale() and getLocale() return this tag: baseLocale() gives the language code back.
  return {
    locale: intlLocale(locale),
    messages
  };
});
