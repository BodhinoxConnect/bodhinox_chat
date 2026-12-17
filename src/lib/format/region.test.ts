// Region formats (v1.1-q): the allow-list, the switch, the cookie, and how every shared formatter follows the region.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatCurrency } from '@/lib/currency';
import { formatDate } from './date';
import { formatMajor, formatMoney } from './money';
import {
  activeRegion, effectiveRegion, enableRegionFormats, isRegionFormat, REGION_COOKIE, REGION_FORMATS, regionExample, regionFormatEnabled, regionLabel, weekStart,
} from './region';

const cookies = (region: string | null, others = '') => vi.stubGlobal('document', {
  cookie: [region === null ? '' : `${REGION_COOKIE}=${region}`, others].filter(Boolean).join('; '),
});
/** The dashboard opened in a browser whose cookies hold this region. */
const choose = (region: string | null, others = '') => { cookies(region, others); return enableRegionFormats(); };
/** Intl separates with no-break and narrow no-break spaces. */
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');

beforeEach(() => choose(null));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('the list and the switch', () => {
  it('accepts only the listed tags', () => {
    expect(REGION_FORMATS).toHaveLength(15);
    for (const tag of REGION_FORMATS) expect(isRegionFormat(tag), tag).toBe(true);
    for (const value of ['xx', 'en', 'en_IN', 'EN-in', 'en-IN; x', '../x', '', 5, null, undefined, ['en-IN']]) expect(isRegionFormat(value), String(value)).toBe(false);
  });

  it('is on only for exactly "true"', () => {
    for (const value of ['', 'TRUE', '1', 'yes', ' true']) expect(regionFormatEnabled(value), value).toBe(false);
    expect(regionFormatEnabled('true')).toBe(true);
    vi.stubEnv('REGION_FORMAT_ENABLED', undefined);
    expect(regionFormatEnabled()).toBe(false);
  });

  it('takes the member, then the workspace, skips an invalid stored tag, and is null while off', () => {
    vi.stubEnv('REGION_FORMAT_ENABLED', '');
    expect(effectiveRegion('en-IN', 'de-DE')).toBeNull();
    vi.stubEnv('REGION_FORMAT_ENABLED', 'true');
    expect(effectiveRegion('en-IN', 'de-DE')).toBe('en-IN');
    expect(effectiveRegion(null, 'de-DE')).toBe('de-DE');
    expect(effectiveRegion('zz-ZZ', 'de-DE')).toBe('de-DE');
    expect(effectiveRegion(null, 'zz-ZZ')).toBeNull();
  });
});

describe('activeRegion', () => {
  it('follows the cookie and ignores an unknown value', () => {
    expect(activeRegion()).toBeNull();
    choose('en-IN');
    expect(activeRegion()).toBe('en-IN');
    choose('xx');
    expect(activeRegion()).toBeNull();
    choose('de-DE', 'other=en-US');
    expect(activeRegion()).toBe('de-DE');
    choose(null, `x${REGION_COOKIE}=en-US`);
    expect(activeRegion()).toBeNull();
  });

  it('is null with a cookie outside the dashboard: never enabled, or left', () => {
    cookies('de-DE');
    expect(activeRegion()).toBeNull();
    expect(plain(formatMoney(123450, 'INR', { locale: 'en-IN' }))).toBe('₹1,234.50');
    const leave = choose('de-DE');
    expect(plain(formatMoney(123450, 'INR', { locale: 'en-IN' }))).toBe('1.234,50 ₹');
    leave();
    expect(plain(formatMoney(123450, 'INR', { locale: 'en-IN' }))).toBe('₹1,234.50');
  });

  it('keeps the region the page was drawn with when the cookie changes', () => {
    choose('de-DE');
    cookies('en-US');
    expect(activeRegion()).toBe('de-DE');
  });
});

describe('weekStart', () => {
  it('is Monday or Sunday by region, the region winning over the language', () => {
    expect([weekStart('en-GB'), weekStart('de-DE')]).toEqual([1, 1]);
    expect([weekStart('en-IN'), weekStart('en-US')]).toEqual([0, 0]);
    choose('de-DE');
    expect(weekStart('en-US')).toBe(1);
  });

  it('is Sunday when the runtime has no week info or the locale is malformed', () => {
    vi.spyOn(Intl, 'Locale').mockImplementation(function () { return {}; } as never);
    expect(weekStart('de-DE')).toBe(0);
    vi.restoreAllMocks();
    expect(weekStart('not a locale')).toBe(0);
  });
});

describe('labels and examples', () => {
  it('names every region and shows its formats', () => {
    for (const tag of REGION_FORMATS) {
      expect(regionLabel(tag, 'en'), tag).toMatch(/.+ \(.+\)/);
      expect(regionExample(tag), tag).not.toBe('');
    }
    expect(regionLabel('en-IN', 'en')).toBe('India (English)');
    expect(regionLabel('en-IN', 'de')).toBe('Indien (Englisch)');
    expect(regionExample('en-IN')).toContain('12,34,567.89');
  });

  it('never throws', () => {
    expect(regionLabel('en-IN', 'not a locale')).toBe('en-IN');
    expect(regionExample('en-IN', new Date(Number.NaN))).toBe('');
  });
});

describe('the shared formatters follow the region', () => {
  const at = '2026-12-16T09:15:00Z';
  const now = new Date('2026-12-16T10:00:00Z');
  const timeZone = 'Asia/Kolkata'; // 14:45
  const day = () => plain(formatDate(at, { style: 'day', now, timeZone, locale: 'ko' }));
  const time = () => plain(formatDate(at, { style: 'time', now, timeZone, locale: 'ko' }));
  const number = () => plain(formatMajor(1234567.89, null, { locale: 'ko' }));

  it.each([
    ['en-IN', '16 Dec 2026', '2:45 pm', '12,34,567.89'],
    ['en-US', 'Dec 16, 2026', '2:45 PM', '1,234,567.89'],
    ['en-GB', '16 Dec 2026', '14:45', '1,234,567.89'],
    ['de-DE', '16. Dez. 2026', '14:45', '1.234.567,89'],
    ['fr-FR', '16 déc. 2026', '14:45', '1 234 567,89'],
    ['zh-CN', '2026年12月16日', '14:45', '1,234,567.89'],
  ])('%s wins over the passed locale', (region, date, clock, grouped) => {
    choose(region);
    expect([day(), time(), number()]).toEqual([date, clock, grouped]);
  });

  it('groups rupees in lakhs for India, whatever the interface language', () => {
    for (const region of ['en-IN', 'hi-IN']) {
      choose(region);
      expect(plain(formatMoney(123456750, 'INR', { locale: 'en' }))).toBe('₹12,34,567.50');
      expect(plain(formatCurrency(1234567, 'INR'))).toBe('₹12,34,567');
      expect(formatCurrency(1234567, 'United States')).toBe('United States 12,34,567');
    }
  });

  it('keeps relative times in the interface language', () => {
    const before = formatDate('2026-12-16T09:55:00Z', { style: 'relative', now, locale: 'es' });
    choose('de-DE');
    expect(formatDate('2026-12-16T09:55:00Z', { style: 'relative', now, locale: 'es' })).toBe(before);
  });
});
