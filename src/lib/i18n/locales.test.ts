import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ALL_LOCALES, APP_LOCALES, baseLocale, DAILY_INDIC, DAILY_ONLY_LOCALES, deploymentLocale, effectiveLocale, enabledLocales, FULL_INDIC,
  intlLocale, isAppLocale, LOCALE_META, localeDir,
} from './locales';

afterEach(() => vi.unstubAllEnvs());

describe('interface languages', () => {
  it.each([undefined, '', '  ', ','])('offers the four core languages while APP_EXTRA_LOCALES is %j', (value) => {
    vi.stubEnv('APP_EXTRA_LOCALES', value);
    expect(enabledLocales()).toEqual([...APP_LOCALES]);
    expect(isAppLocale('hi')).toBe(false);
    expect(effectiveLocale('hi', 'es')).toBe('es');
    expect(effectiveLocale(null, 'hi')).toBe('en');
  });

  it('adds Hindi when the setting lists it', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    expect(enabledLocales()).toEqual([...APP_LOCALES, 'hi']);
    expect(isAppLocale('hi')).toBe(true);
    expect(effectiveLocale('hi', 'es')).toBe('hi');
  });

  it('adds German, French and Chinese when the setting lists them', () => {
    expect(enabledLocales('de,fr,zh')).toEqual([...APP_LOCALES, 'de', 'fr', 'zh']);
    vi.stubEnv('APP_EXTRA_LOCALES', '');
    for (const code of ['de', 'fr', 'zh']) expect(isAppLocale(code), code).toBe(false);
  });

  it('adds Arabic only when the setting lists it', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', '');
    expect(isAppLocale('ar')).toBe(false);
    expect(effectiveLocale('ar', 'ar')).toBe('en');
    expect(enabledLocales('ar')).toEqual([...APP_LOCALES, 'ar']);
  });

  it('offers the eight Indian languages when the setting lists them, in picker order', () => {
    expect(enabledLocales('te,mr')).toEqual([...APP_LOCALES, 'te', 'mr']);
    expect(enabledLocales('pa,ml,hi,bn,te,gu,ta,mr,kn')).toEqual([...APP_LOCALES, 'hi', ...FULL_INDIC, ...DAILY_INDIC]);
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    for (const code of [...FULL_INDIC, ...DAILY_INDIC]) expect(isAppLocale(code), code).toBe(false);
    // The tag for Intl is never a stored or accepted language.
    vi.stubEnv('APP_EXTRA_LOCALES', 'mr');
    expect([isAppLocale('mr'), isAppLocale(intlLocale('mr'))]).toEqual([true, false]);
  });

  it('reads right to left for Arabic only', () => {
    expect(localeDir('ar')).toBe('rtl');
    for (const code of [...ALL_LOCALES.filter((c) => c !== 'ar'), 'xx', '']) expect(localeDir(code), code).toBe('ltr');
  });

  it('reads the list loosely, once each, and ignores unknown codes', () => {
    expect(enabledLocales(' HI , hi ')).toEqual([...APP_LOCALES, 'hi']);
    expect(enabledLocales('xx,../x,en')).toEqual([...APP_LOCALES]);
  });

  it('keeps the deployment language to the four built ones', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'hi');
    expect(deploymentLocale()).toBe('en');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'ko');
    expect(deploymentLocale()).toBe('ko');
  });

  it('describes all seventeen languages, in picker order', () => {
    expect(Object.keys(LOCALE_META)).toEqual([...ALL_LOCALES]);
    expect([...ALL_LOCALES]).toEqual([...APP_LOCALES, 'hi', ...FULL_INDIC, ...DAILY_INDIC, 'ar', 'de', 'fr', 'zh']);
    expect(ALL_LOCALES).toHaveLength(17);
    expect(DAILY_ONLY_LOCALES).toEqual(['mr', 'bn', 'gu', 'pa', 'ar', 'de', 'fr', 'zh']);
    expect(ALL_LOCALES.filter((code) => LOCALE_META[code].dir === 'rtl')).toEqual(['ar']);
  });

  it('gives Intl Latin digits for Marathi and Bengali and leaves the other tags alone', () => {
    for (const code of ALL_LOCALES) {
      expect(intlLocale(code)).toBe(code === 'mr' || code === 'bn' ? `${code}-u-nu-latn` : code);
      expect(baseLocale(intlLocale(code))).toBe(code);
      if (code !== 'ar') expect(new Intl.NumberFormat(intlLocale(code)).format(12), code).toBe('12');
    }
  });
});
