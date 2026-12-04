import { describe, expect, it } from 'vitest';

import { autoDiscountBody } from './discounts';

type Draft = Parameters<typeof autoDiscountBody>[0];
const draft = (startsAt: string, endsAt: string): Draft => ({
  id: null, version: 1, name: 'Weekend', kind: 'percent_off_over', min: '', amount: '', percent: '10', buy: '2', get: '1', products: [], active: true,
  startsAt, endsAt,
});

describe('automatic discount start and end in the workspace zone', () => {
  it('keeps "until 23:59" at the end of the workspace day', () => {
    expect(autoDiscountBody(draft('2026-12-01T00:00', '2026-12-31T23:59'), 'INR', 'Asia/Kolkata')).toMatchObject({
      starts_at: '2026-11-30T18:30:00.000Z', ends_at: '2026-12-31T18:29:00.000Z',
    });
    expect(autoDiscountBody(draft('', '2026-12-31T23:59'), 'USD', 'America/New_York')).toMatchObject({
      starts_at: null, ends_at: '2027-01-01T04:59:00.000Z',
    });
  });

  it('refuses a time that does not exist in the zone (DST gap) instead of shifting it', () => {
    expect(autoDiscountBody(draft('2026-03-08T02:30', ''), 'USD', 'America/New_York')).toBeNull();
    expect(autoDiscountBody(draft('2026-03-08T03:30', ''), 'USD', 'America/New_York')).toMatchObject({ starts_at: '2026-03-08T07:30:00.000Z' });
  });
});
