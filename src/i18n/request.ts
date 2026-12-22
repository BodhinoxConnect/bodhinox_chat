import { getRequestConfig } from 'next-intl/server';
import { cookies } from 'next/headers';

import { mergeMessages, type Catalogue } from '@/lib/i18n/fallback';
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

export default getRequestConfig(async () => {
  // The member's language (their own choice, else the workspace default) is
  // mirrored into a cookie by /api/account/locale; without it, the
  // deployment's NEXT_PUBLIC_APP_LOCALE, defaulting to 'en' (next-intl's
  // documented "without i18n routing" setup).
  // isAppLocale is also the allow-list for the import path in loadMessages.
  const chosen = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isAppLocale(chosen) ? chosen : deploymentLocale();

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
