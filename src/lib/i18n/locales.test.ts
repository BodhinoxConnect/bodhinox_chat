import { afterEach, describe, expect, it, vi } from 'vitest';

import { ALL_LOCALES, APP_LOCALES, deploymentLocale, effectiveLocale, enabledLocales, isAppLocale, LOCALE_META } from './locales';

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

  it('reads the list loosely, once each, and ignores unshipped and unknown codes', () => {
    expect(enabledLocales(' HI , hi ')).toEqual([...APP_LOCALES, 'hi']);
    expect(enabledLocales('ar,xx,../x,en')).toEqual([...APP_LOCALES]);
  });

  it('keeps the deployment language to the four built ones', () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'hi');
    expect(deploymentLocale()).toBe('en');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'ko');
    expect(deploymentLocale()).toBe('ko');
  });

  it('describes all nine languages', () => {
    expect(Object.keys(LOCALE_META).sort()).toEqual([...ALL_LOCALES].sort());
    expect(ALL_LOCALES).toHaveLength(9);
    expect(ALL_LOCALES.filter((code) => LOCALE_META[code].dir === 'rtl')).toEqual(['ar']);
  });
});
