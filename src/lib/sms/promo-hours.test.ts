import { describe, expect, it } from 'vitest';
import type { ActiveSendGuard } from '@/lib/send-guard/guard';
import { promoSmsHoldUntil } from './promo-hours';

const at = (clock: string, day = '2027-04-13') => new Date(`${day}T${clock}+05:30`);
const quiet = (quietStart: number, quietEnd: number, workspaceZone = 'Asia/Kolkata'): ActiveSendGuard =>
  ({ settings: { quietHoursEnabled: true, quietStart: quietStart * 60, quietEnd: quietEnd * 60, weeklyMarketingLimit: null }, workspaceZone });

describe('promoSmsHoldUntil', () => {
  it.each([
    ['09:59:59', at('10:00:00')], ['10:00:00', null], ['20:59:59', null], ['21:00:00', at('10:00:00', '2027-04-14')], ['00:00:00', at('10:00:00')], ['23:59:59', at('10:00:00', '2027-04-14')],
  ])('%s India time, without quiet hours', (clock, until) => { expect(promoSmsHoldUntil(at(clock))).toEqual(until); });

  it('takes the later opening when quiet hours are on, and no quiet hours can make it earlier', () => {
    expect(promoSmsHoldUntil(at('09:00:00'), quiet(21, 9))).toEqual(at('10:00:00'));
    expect(promoSmsHoldUntil(at('09:00:00'), quiet(21, 12))).toEqual(at('12:00:00'));
    expect(promoSmsHoldUntil(at('10:30:00'), quiet(21, 12))).toEqual(at('12:00:00'));
    expect(promoSmsHoldUntil(at('12:00:00'), quiet(21, 12))).toBeNull();
  });

  it('never names a time that is closed again: quiet hours that end after 21:00 mean the next morning', () => {
    expect(promoSmsHoldUntil(at('20:30:00'), quiet(20, 22))).toEqual(at('10:00:00', '2027-04-14'));
    // Hours that never meet: some later time, not an endless loop.
    expect(promoSmsHoldUntil(at('12:00:00'), quiet(9, 22))!.getTime()).toBeGreaterThan(at('12:00:00').getTime());
  });

  it("uses the person's own zone for the quiet hours, India time for the fixed window", () => {
    expect(promoSmsHoldUntil(at('11:00:00'), quiet(21, 9, 'America/New_York'), '919876543210')).toBeNull();
  });
});
