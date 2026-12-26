import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneTimeZone, usesContactTimeZone } from './contact-time-zone';

const NOW = new Date('2026-12-27T00:00:00Z');
afterEach(() => { vi.unstubAllEnvs(); });

describe('phoneTimeZone (A06, 146)', () => {
  const clock = (phone: string, at = NOW) => {
    const timeZone = phoneTimeZone(phone, NOW);
    return timeZone && new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(at);
  };

  it.each([['+919876543210', '05:30'], ['971501234567', '04:00'], ['+4915112345678', '01:00'], ['+77011234567', '05:00'], ['+6591234567', '08:00']])(
    'uses the one clock of the country of %s', (phone, time) => { expect(clock(phone)).toBe(time); });

  it('follows the clock change of the country', () => {
    expect(clock('+4915112345678', new Date('2027-07-01T00:00:00Z'))).toBe('02:00');
  });

  it.each([['USA or Canada', '+14155550100'], ['Russia', '+79161234567'], ['Australia', '+61412345678'], ['Brazil', '+5511912345678'],
    ['Indonesia', '+6281234567890'], ['Spain with the Canary Islands', '+34612345678'], ['Réunion or Mayotte', '+262692123456'],
    ['an unknown code', '+999123456789'], ['a wrong number', '12345'], ['a username', 'asha.shop'], ['no number', null], ['an empty number', '']])(
    'does not guess for %s', (_name, phone) => { expect(phoneTimeZone(phone, NOW)).toBeNull(); });
});

describe('usesContactTimeZone', () => {
  it('needs the tick and exactly `true` in the switch', () => {
    for (const value of ['', 'false', 'TRUE', '1']) {
      vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', value);
      expect(usesContactTimeZone({ contact_timezone: true })).toBe(false);
    }
    vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', 'true');
    expect(usesContactTimeZone({ contact_timezone: true })).toBe(true);
    for (const config of [{}, { contact_timezone: 'true' }, { contact_timezone: false }, null, undefined]) expect(usesContactTimeZone(config)).toBe(false);
  });
});
