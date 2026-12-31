import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneTimeZone, usesContactTimeZone } from './contact-time-zone';
import { planSmartDelay } from './nodes/smart-delay';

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

  it('gives a number the same answer on every day of the year', () => {
    // Ukraine's table has a zone that changes its clocks on other days than Kyiv, or not at all.
    const days = Array.from({ length: 366 }, (_, day) => new Date(NOW.getTime() + day * 86_400_000));
    const answers = (phone: string) => new Set(days.map((day) => phoneTimeZone(phone, day)));
    expect(answers('+380501234567')).toEqual(new Set([null]));
    for (const phone of ['+4915112345678', '+919876543210', '+971501234567']) expect(answers(phone), phone).toEqual(new Set([phoneTimeZone(phone, NOW)]));
  });
});

describe("a pause in the contact's zone", () => {
  /** When a pause of one minute ends for a German number that may only be written to in this window. */
  const ends = (now: string, from: string, to: string, weekdays: number[] = []) => {
    const at = new Date(now);
    const plan = planSmartDelay({ mode: 'duration', amount: 1, unit: 'minutes', send_window: { from, to, weekdays } }, { now: at, timezone: phoneTimeZone('+4915112345678', at)! });
    return plan.kind === 'wait' ? plan.until.toISOString() : plan.kind;
  };

  it('ends at the same wall time on the day the clocks change', () => {
    // 28 March 2027 is one hour shorter, 31 October 2027 one hour longer: 9:00 is 7:00 and 8:00 UTC there.
    expect([ends('2027-03-27T20:00:00Z', '09:00', '18:00'), ends('2027-10-30T20:00:00Z', '09:00', '18:00')]).toEqual(['2027-03-28T07:00:00.000Z', '2027-10-31T08:00:00.000Z']);
  });

  it('a window over midnight belongs to the day it starts on', () => {
    // Friday 22:00 to 02:00: Saturday 1:30 is still inside, Saturday noon waits for the next Friday.
    expect(ends('2027-01-09T00:30:00Z', '22:00', '02:00', [5])).toBe('2027-01-09T00:31:00.000Z');
    expect(ends('2027-01-09T11:00:00Z', '22:00', '02:00', [5])).toBe('2027-01-15T21:00:00.000Z');
  });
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
