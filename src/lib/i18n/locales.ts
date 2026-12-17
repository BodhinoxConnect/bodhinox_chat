/**
 * The app's interface languages and the cookie that picks one per browser.
 * The cookie only mirrors a stored choice (the member's own language, else the
 * workspace default); /api/account/locale sets it from the database.
 *
 * Four core languages are always offered and fully translated. Extra ones are
 * offered only where APP_EXTRA_LOCALES lists them; what they do not translate
 * yet shows in English (fallback.ts). How to add one: docs/i18n/README.md.
 */
export const APP_LOCALES = ['en', 'es', 'ko', 'pt'] as const;
export type CoreLocale = (typeof APP_LOCALES)[number];

/** Every language code the database accepts. */
export const ALL_LOCALES = [...APP_LOCALES, 'hi', 'ar', 'de', 'fr', 'zh'] as const;
export type AppLocale = (typeof ALL_LOCALES)[number];

/** Extra languages with a catalogue file in messages/ (and an import in email-locale.ts). */
const SHIPPED_EXTRA_LOCALES: readonly string[] = ['hi', 'ar', 'de', 'fr', 'zh'] satisfies AppLocale[];

/** Writing direction (see localeDir) and the font group the root layout loads. */
export const LOCALE_META: Record<AppLocale, { dir: 'ltr' | 'rtl'; font: 'latin' | 'devanagari' | 'arabic' | 'cjk' }> = {
  en: { dir: 'ltr', font: 'latin' },
  es: { dir: 'ltr', font: 'latin' },
  ko: { dir: 'ltr', font: 'latin' },
  pt: { dir: 'ltr', font: 'latin' },
  hi: { dir: 'ltr', font: 'devanagari' },
  ar: { dir: 'rtl', font: 'arabic' },
  de: { dir: 'ltr', font: 'latin' },
  fr: { dir: 'ltr', font: 'latin' },
  zh: { dir: 'ltr', font: 'cjk' },
};

/** `<html dir>` for a language; anything unknown reads left to right. */
export function localeDir(locale: string): 'ltr' | 'rtl' {
  return LOCALE_META[locale as AppLocale]?.dir ?? 'ltr';
}

export const LOCALE_COOKIE = 'bodhinox_locale';

export function isCoreLocale(value: unknown): value is CoreLocale {
  return typeof value === 'string' && (APP_LOCALES as readonly string[]).includes(value);
}

/**
 * The languages this deployment offers: the core four plus the shipped ones in
 * APP_EXTRA_LOCALES (comma list, empty by default; anything else is ignored).
 * The variable is server-only: in the browser this is always the four, so
 * client code gets the list from /api/account/locale or /api/account/workspace.
 */
export function enabledLocales(env = process.env.APP_EXTRA_LOCALES): AppLocale[] {
  const extra = (env ?? '').split(',').map((code) => code.trim().toLowerCase());
  return ALL_LOCALES.filter((code) => isCoreLocale(code) || (SHIPPED_EXTRA_LOCALES.includes(code) && extra.includes(code)));
}

/** A language this deployment offers. Also the allow-list before a locale reaches an import path. */
export function isAppLocale(value: unknown): value is AppLocale {
  return typeof value === 'string' && (enabledLocales() as readonly string[]).includes(value);
}

/** The deployment's default, from NEXT_PUBLIC_APP_LOCALE (a core language), else English. */
export function deploymentLocale(): CoreLocale {
  const env = process.env.NEXT_PUBLIC_APP_LOCALE;
  return isCoreLocale(env) ? env : 'en';
}

/** The member's own choice, else the workspace default, else the deployment default. */
export function effectiveLocale(member: string | null | undefined, workspace: string | null | undefined): AppLocale {
  if (isAppLocale(member)) return member;
  if (isAppLocale(workspace)) return workspace;
  return deploymentLocale();
}
