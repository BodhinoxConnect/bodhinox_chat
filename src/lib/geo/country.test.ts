import { describe, expect, it } from 'vitest';
import { countryOf, geoCountryHeader } from './country';

const env = { GEO_COUNTRY_HEADER: 'CF-IPCountry' };
const of = (value: string | null, e: Record<string, string | undefined> = env) =>
  countryOf(new Headers(value === null ? {} : { 'cf-ipcountry': value }), e);

describe('country lookup', () => {
  it('is unknown without a valid configured header name', () => {
    expect(geoCountryHeader({})).toBeNull();
    expect(of('IN', {})).toBeNull();
    for (const name of ['', '  ', 'bad name', 'x:y', 'a\nb', 'x'.repeat(65)]) {
      expect(geoCountryHeader({ GEO_COUNTRY_HEADER: name })).toBeNull();
      expect(of('IN', { GEO_COUNTRY_HEADER: name })).toBeNull();
    }
    expect(geoCountryHeader({ GEO_COUNTRY_HEADER: ' CF-IPCountry ' })).toBe('cf-ipcountry');
  });

  it('reads two letters in any case and refuses everything else', () => {
    expect(of('in')).toBe('IN');
    expect(of(' us ')).toBe('US');
    for (const value of ['XX', 'zz', 'T1', 'EU', 'AP', 'A1', 'A2', 'IND', '1N', '', null]) expect(of(value)).toBeNull();
  });

  it('never falls back to the address headers', () => {
    const asked: string[] = [];
    const headers = { get: (name: string) => { asked.push(name); return null; } } as unknown as Headers;
    expect(countryOf(headers, env)).toBeNull();
    expect(asked).toEqual(['cf-ipcountry']);
  });
});
