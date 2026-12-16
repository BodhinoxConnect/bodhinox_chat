// V1.2 website chat (v1.2-w6): the widget's built-in strings in the language picked for one visitor
// (the chat frame's nested provider and the loader's labels). Server only: it loads a whole catalogue.
import { createTranslator } from 'next-intl';
import type { AppLocale } from '@/lib/i18n/locales';

export type WidgetStrings = Record<string, unknown>;

/** The WebchatWidget namespace of one language (the module system caches the file); English when it is missing. */
export async function widgetStrings(locale: AppLocale): Promise<WidgetStrings> {
  try {
    const own = (await import(`../../../messages/${locale}.json`)).default.WebchatWidget;
    if (own) return own;
  } catch {
    // Falls through to English.
  }
  return (await import('../../../messages/en.json')).default.WebchatWidget;
}

/** A translator over widgetStrings(locale). */
export function widgetTranslator(locale: AppLocale, strings: WidgetStrings): (key: string, values?: Record<string, string>) => string {
  return createTranslator({ locale, messages: { WebchatWidget: strings }, namespace: 'WebchatWidget' as never }) as unknown as
    (key: string, values?: Record<string, string>) => string;
}
