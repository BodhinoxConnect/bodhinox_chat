import { describe, expect, it } from 'vitest';
import { inactiveDays, inactivityStage, phoneAppActivity, phoneAppAnchor } from './phone-app-activity';

const now = new Date('2027-02-20T12:00:00.000Z');
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

describe('phone-app activity (v1.1-e)', () => {
  it('gives the highest stage reached, none before day 10 or from day 14', () => {
    expect([0, 9, 10, 11, 12, 13, 14, 30].map(inactivityStage)).toEqual([null, null, 10, 10, 12, 13, null, null]);
  });

  it('counts whole days and never goes negative', () => {
    expect(inactiveDays(new Date(ago(10).getTime() + 1), now)).toBe(9);
    expect(inactiveDays(ago(10), now)).toBe(10);
    expect(inactiveDays(ago(-2), now)).toBe(0);
  });

  it('counts from the later of the last activity and the connection', () => {
    expect(phoneAppAnchor({ phone_app_last_seen_at: ago(3), coexistence_onboarded_at: ago(20) })).toEqual(ago(3));
    expect(phoneAppAnchor({ phone_app_last_seen_at: ago(20), coexistence_onboarded_at: ago(3) })).toEqual(ago(3));
    expect(phoneAppAnchor({ phone_app_last_seen_at: null, coexistence_onboarded_at: ago(3) })).toEqual(ago(3));
  });

  it('is amber from day 10, red on day 13 and plain again from day 14', () => {
    const level = (days: number) => phoneAppActivity({ phone_app_last_seen_at: ago(days), coexistence_onboarded_at: ago(60) }, now).level;
    expect([9, 10, 12, 13, 14, 40].map(level)).toEqual(['ok', 'warn', 'warn', 'danger', 'ok', 'ok']);
    // Connected long ago and never seen: no alarm either.
    expect(phoneAppActivity({ coexistence_onboarded_at: ago(40) }, now)).toMatchObject({ seen: false, days: 40, level: 'ok' });
  });

  it('says whether anything was seen since the connection', () => {
    expect(phoneAppActivity({ phone_app_last_seen_at: ago(4), coexistence_onboarded_at: ago(60) }, now))
      .toEqual({ last_seen_at: ago(4).toISOString(), seen: true, days: 4, level: 'ok' });
    expect(phoneAppActivity({ coexistence_onboarded_at: ago(11) }, now))
      .toEqual({ last_seen_at: ago(11).toISOString(), seen: false, days: 11, level: 'warn' });
    // Activity from an earlier connection does not count for this one.
    expect(phoneAppActivity({ phone_app_last_seen_at: ago(30), coexistence_onboarded_at: ago(5) }, now)).toMatchObject({ seen: false, days: 5 });
  });
});
