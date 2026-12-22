import { describe, expect, it } from 'vitest';
import { countryOfTimeZone } from './time-zone-country';

describe('country of a time zone (left-c)', () => {
  it('knows current names, old names browsers still report, and every zone this runtime lists with a place', () => {
    for (const [zone, country] of [['Asia/Kolkata', 'IN'], ['Asia/Calcutta', 'IN'], ['America/New_York', 'US'], ['Europe/Amsterdam', 'NL'], ['Asia/Katmandu', 'NP'],
      ['Europe/Kiev', 'UA'], ['America/Argentina/Buenos_Aires', 'AR'], ['Asia/Ho_Chi_Minh', 'VN'], ['Asia/Saigon', 'VN']]) expect(countryOfTimeZone(zone), zone).toBe(country);
    const unknown = Intl.supportedValuesOf('timeZone').filter((zone) => zone.includes('/') && !zone.startsWith('Etc/') && !countryOfTimeZone(zone));
    expect(unknown).toEqual([]);
  });
  it('answers null for anything else', () => {
    for (const bad of ['UTC', 'Etc/GMT+5', 'EST', '', 'Asia/Nowhere', 'asia/kolkata', "Asia/Kolkata'; DROP", 'Asia/Kolkata\n', 'x'.repeat(65), 'constructor', '__proto__', null, undefined, 5, {}, ['Asia/Kolkata']])
      expect(countryOfTimeZone(bad), String(bad)).toBeNull();
  });
});
