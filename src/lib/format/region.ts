/**
 * Region formats (v1.1-q): how dates, clock times, numbers, currency and the week start are written,
 * chosen apart from the interface language. A region is one tag of the list below, used as the Intl
 * locale. No region means today's behaviour: formats follow the interface language.
 *
 * /api/account/locale mirrors the member's choice (else the workspace's) into the REGION_COOKIE cookie
 * and only the signed-in app in the browser reads it (enableRegionFormats), so emails, PDFs, invoices, tax
 * exports, API output and the public shop, booking and sign-in pages never change.
 * Relative times ("5 min ago") stay in the interface language.
 * Typed amounts follow the same region through money-input.ts.
 */

export const REGION_FORMATS = [
  'en-IN', 'hi-IN', 'en-US', 'en-GB', 'en-AU', 'en-AE', 'en-SG', 'de-DE', 'fr-FR',
  'es-ES', 'es-MX', 'pt-BR', 'pt-PT', 'ko-KR', 'zh-CN',
] as const;
export type RegionFormat = (typeof REGION_FORMATS)[number];

export const REGION_COOKIE = 'bodhinox_region';

/** The allow-list: only an exact tag of the list. */
export function isRegionFormat(value: unknown): value is RegionFormat {
  return typeof value === 'string' && (REGION_FORMATS as readonly string[]).includes(value);
}

/** REGION_FORMAT_ENABLED, on only for exactly "true". Server only: the browser always sees it unset. */
export function regionFormatEnabled(env = process.env.REGION_FORMAT_ENABLED): boolean {
  return env === 'true';
}

/** The member's own region, else the workspace's, else null. Server only (always null while switched off). */
export function effectiveRegion(member: unknown, workspace: unknown): RegionFormat | null {
  if (!regionFormatEnabled()) return null;
  if (isRegionFormat(member)) return member;
  return isRegionFormat(workspace) ? workspace : null;
}

let active: RegionFormat | null = null;

/**
 * Reads the cookie once and formats with its region until the returned function runs. Called in an effect of the
 * dashboard shell (WorkspaceTimeZoneProvider), before any page inside it is drawn. Nothing follows a later
 * cookie: a changed region reloads the page, so one screen never mixes two formats.
 */
export function enableRegionFormats(): () => void {
  if (typeof document === 'undefined') return () => {};
  const pair = document.cookie.split('; ').find((part) => part.startsWith(`${REGION_COOKIE}=`));
  const value = pair?.slice(REGION_COOKIE.length + 1);
  active = isRegionFormat(value) ? value : null;
  return () => { active = null; };
}

/** The region this page formats with; null on the server and outside the dashboard. */
export function activeRegion(): RegionFormat | null {
  return active;
}

/** 0 = Sunday … 6 = Saturday: the first day of the week (Intl weekInfo; Sunday when unknown). */
export function weekStart(locale: string): number {
  try {
    const info = (new Intl.Locale(activeRegion() ?? locale) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } });
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    return firstDay ? firstDay % 7 : 0;
  } catch {
    return 0;
  }
}

/** "India (Hindi)" in the interface language; the tag itself when the runtime cannot name it. */
export function regionLabel(tag: RegionFormat, uiLocale: string): string {
  try {
    const { language, region } = new Intl.Locale(tag);
    const regionName = new Intl.DisplayNames([uiLocale], { type: 'region' }).of(region!);
    const languageName = new Intl.DisplayNames([uiLocale], { type: 'language' }).of(language);
    return `${regionName} (${languageName})`;
  } catch {
    return tag;
  }
}

/** A sample of the tag's formats: "12,34,567.89 · 16 Dec 2026 · 2:45 pm". */
export function regionExample(tag: RegionFormat, now = new Date()): string {
  try {
    return [
      new Intl.NumberFormat(tag, { minimumFractionDigits: 2 }).format(1234567.89),
      new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', year: 'numeric' }).format(now),
      new Intl.DateTimeFormat(tag, { hour: 'numeric', minute: '2-digit' }).format(now),
    ].join(' · ');
  } catch {
    return '';
  }
}
