// V1.2 website chat (v1.2-w6): web_widgets.appearance, pure (no node imports; the Settings tab and the
// chat frame import it too).
//   parseAppearance       what is stored, field by field; anything malformed reads as its default
//   parseAppearanceInput  what an admin sends: the whole object, or null when anything is wrong
//   publicAppearance      what a visitor's browser may get, for one language
// Colours are #rrggbb only, pictures are media library ids only, and there is no CSS, font or URL field.
import { APP_LOCALES, deploymentLocale, isCoreLocale, type AppLocale } from '@/lib/i18n/locales';

export const LAUNCHER_ICONS = ['chat', 'message', 'help'] as const;
export const BUBBLES = ['round', 'soft', 'square'] as const;
export const DARK_MODES = ['light', 'auto'] as const;
export const APPEARANCE_TEXT_MAX = { title: 40, greeting: 300, away: 300 } as const;
/** The largest launcher or header picture, in bytes. */
export const APPEARANCE_IMAGE_MAX = 1024 * 1024;

export type LauncherIcon = (typeof LAUNCHER_ICONS)[number];
export type BubbleShape = (typeof BUBBLES)[number];
export type AppearanceTextKey = keyof typeof APPEARANCE_TEXT_MAX;
export type AppearanceTexts = Partial<Record<AppLocale, Partial<Record<AppearanceTextKey, string>>>>;

export interface WidgetAppearance {
  /** '#rrggbb' in lower case, or null for the built-in colours. */
  color: string | null;
  launcher_icon: LauncherIcon;
  /** media_objects ids of this workspace. */
  launcher_image: string | null;
  avatar: string | null;
  bubble: BubbleShape;
  dark_mode: (typeof DARK_MODES)[number];
  language: 'auto' | AppLocale;
  greeting: boolean;
  texts: AppearanceTexts;
  /** Only has an effect with the plan feature web_chat_unbranded. */
  hide_branding: boolean;
}

export const DEFAULT_APPEARANCE: WidgetAppearance = {
  color: null, launcher_icon: 'chat', launcher_image: null, avatar: null, bubble: 'round', dark_mode: 'light',
  language: 'auto', greeting: false, texts: {}, hide_branding: false,
};

const COLOR = /^#[0-9a-f]{6}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Control characters and lone surrogates (PostgreSQL refuses both NUL and half a character in jsonb).
const BAD_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cs}]/u;
const BAD_IN_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cs}]/u;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Each reader answers undefined for a value it does not accept.
type Reader<T> = (value: unknown, strict: boolean) => T | undefined;
const oneOf = <T extends string>(values: readonly T[]): Reader<T> => (value) => values.find((item) => item === value);
const flag: Reader<boolean> = (value) => (typeof value === 'boolean' ? value : undefined);
const matching = (pattern: RegExp): Reader<string | null> => (value) =>
  value === null ? null : typeof value === 'string' && pattern.test(value) ? value.toLowerCase() : undefined;

function text(key: AppearanceTextKey, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const out = value.replace(/\r\n/g, '\n').trim();
  if (out.length > APPEARANCE_TEXT_MAX[key] || (key === 'title' ? BAD_IN_LINE : BAD_IN_TEXT).test(out)) return undefined;
  return out;
}

const texts: Reader<AppearanceTexts> = (value, strict) => {
  if (!isRecord(value)) return undefined;
  if (strict && !Object.keys(value).every(isCoreLocale)) return undefined;
  const out: AppearanceTexts = {};
  for (const locale of APP_LOCALES) {
    const own = value[locale];
    if (own === undefined) continue;
    if (!isRecord(own) || Object.keys(own).some((key) => !Object.hasOwn(APPEARANCE_TEXT_MAX, key))) {
      if (strict) return undefined;
      if (!isRecord(own)) continue;
    }
    const kept: Partial<Record<AppearanceTextKey, string>> = {};
    for (const key of Object.keys(APPEARANCE_TEXT_MAX) as AppearanceTextKey[]) {
      if (own[key] === undefined) continue;
      const read = text(key, own[key]);
      if (read === undefined && strict) return undefined;
      if (read) kept[key] = read;
    }
    if (Object.keys(kept).length) out[locale] = kept;
  }
  return out;
};

const READERS: { [K in keyof WidgetAppearance]: Reader<WidgetAppearance[K]> } = {
  color: matching(COLOR), launcher_icon: oneOf(LAUNCHER_ICONS), launcher_image: matching(UUID), avatar: matching(UUID),
  bubble: oneOf(BUBBLES), dark_mode: oneOf(DARK_MODES), language: oneOf(['auto', ...APP_LOCALES]), greeting: flag, texts, hide_branding: flag,
};
const KEYS = Object.keys(READERS) as (keyof WidgetAppearance)[];

/** The stored object with each malformed or missing field at its default. Keys always come in one order. */
export function parseAppearance(raw: unknown): WidgetAppearance {
  const source = isRecord(raw) ? raw : {};
  return Object.fromEntries(KEYS.map((key) => [key, READERS[key](source[key], false) ?? DEFAULT_APPEARANCE[key]])) as unknown as WidgetAppearance;
}

/** An admin's whole appearance (every key, no other key), normalised; null when anything is not accepted. */
export function parseAppearanceInput(body: unknown): WidgetAppearance | null {
  if (!isRecord(body) || Object.keys(body).some((key) => !Object.hasOwn(READERS, key))) return null;
  const entries = KEYS.map((key) => [key, READERS[key](body[key], true)] as const);
  return entries.some(([, value]) => value === undefined) ? null : Object.fromEntries(entries) as unknown as WidgetAppearance;
}

/** The media ids an appearance names (each once). */
export function mediaIdsOf(appearance: WidgetAppearance): string[] {
  return [...new Set([appearance.launcher_image, appearance.avatar].filter((id): id is string => id !== null))];
}

function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(color.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of two #rrggbb colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const ON_LIGHT = '#000000';
const ON_DARK = '#ffffff';

/** The text colour on a brand colour: white or black, whichever reads better (always at least 4.5:1; near-black would not be). */
export function onColor(color: string): string {
  return contrastRatio(color, ON_DARK) >= contrastRatio(color, ON_LIGHT) ? ON_DARK : ON_LIGHT;
}

/** The widget's language: the fixed one, else the visitor's best supported Accept-Language, else the deployment's. */
export function pickLocale(acceptLanguage: string | null | undefined, fixed: WidgetAppearance['language']): AppLocale {
  if (fixed !== 'auto') return fixed;
  const wanted = (acceptLanguage ?? '').slice(0, 500).split(',').slice(0, 8).map((entry) => {
    const [tag, ...params] = entry.trim().toLowerCase().split(';');
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    return { locale: tag.trim().split('-')[0], weight: weight >= 0 && weight <= 1 ? weight : 0 };
  }).filter((entry) => entry.weight > 0 && isCoreLocale(entry.locale)).sort((a, b) => b.weight - a.weight);
  const best = wanted[0]?.locale;
  return isCoreLocale(best) ? best : deploymentLocale();
}

/** What the chat frame and the loader get: one language's texts and picture paths, never storage keys. */
export interface PublicAppearance {
  locale: AppLocale;
  color: string | null;
  onColor: string | null;
  bubble: BubbleShape;
  darkMode: WidgetAppearance['dark_mode'];
  avatarUrl: string | null;
  launcher: { icon: LauncherIcon; image: string | null };
  /** text null = the built-in greeting. */
  greeting: { on: boolean; text: string | null };
  /** null = the built-in string. Owner texts are plain strings, never message formats. */
  title: string | null;
  away: string | null;
  branded: boolean;
}

export function publicAppearance(appearance: WidgetAppearance,
  { key, unbranded, locale }: { key: string; unbranded: boolean; locale: AppLocale }): PublicAppearance {
  const asset = (id: string | null) => (id ? `/api/public/webchat/${key}/asset/${id}` : null);
  const own = appearance.texts[locale] ?? {};
  return {
    locale, color: appearance.color, onColor: appearance.color && onColor(appearance.color), bubble: appearance.bubble,
    darkMode: appearance.dark_mode, avatarUrl: asset(appearance.avatar),
    launcher: { icon: appearance.launcher_icon, image: asset(appearance.launcher_image) },
    greeting: { on: appearance.greeting, text: own.greeting ?? null }, title: own.title ?? null, away: own.away ?? null,
    branded: !(appearance.hide_branding && unbranded),
  };
}
