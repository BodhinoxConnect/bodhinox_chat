import { describe, expect, it } from 'vitest';

import { dateRangeFor, orderQueryParams } from './orders-list-api';
import { parseOrderFilters } from '@/lib/commerce/orders';

describe('orderQueryParams', () => {
  it('sends every list filter, and the server reads back the same filters', () => {
    const params = orderQueryParams({
      status: 'confirmed', source: 'manual', q: ' Asha ', tag: 'VIP', codConfirmation: 'declined', payment: 'cod', cashDue: true,
      from: '2026-11-01T00:00:00.000Z', to: '2026-11-07T23:59:59.999Z',
    });
    expect(Object.fromEntries(params)).toEqual({
      status: 'confirmed', source: 'manual', q: 'Asha', tag: 'VIP', cod_confirmation: 'declined', payment: 'cod', cash_due: '1',
      from: '2026-11-01T00:00:00.000Z', to: '2026-11-07T23:59:59.999Z',
    });
    expect(parseOrderFilters(params)).toMatchObject({
      status: 'confirmed', source: 'manual', q: 'Asha', tag: 'vip', codConfirmation: 'declined', payment: 'cod', cashDue: true,
      from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-11-07T23:59:59.999Z'),
    });
  });

  it('leaves out empty filters', () => {
    expect(orderQueryParams({ status: '', payment: '', cashDue: false, q: '  ', from: null }).toString()).toBe('');
  });
});

describe('dateRangeFor (workspace time zone)', () => {
  // 20:00 UTC on 19 Nov is already 01:30 on 20 Nov in India: "today" there starts at 18:30 UTC on 19 Nov.
  const now = new Date('2026-11-19T20:00:00Z');
  it.each([
    ['today', '2026-11-19T18:30:00.000Z'],
    ['d7', '2026-11-13T18:30:00.000Z'],
    ['d30', '2026-10-21T18:30:00.000Z'],
    ['month', '2026-10-31T18:30:00.000Z'],
  ] as const)('%s starts at India midnight with no end', (preset, from) => {
    expect(dateRangeFor(preset, { from: '', to: '' }, 'Asia/Kolkata', now)).toEqual({ from, to: null });
  });

  it('uses the UTC day in a UTC workspace at the same instant', () => {
    expect(dateRangeFor('today', { from: '', to: '' }, 'UTC', now).from).toBe('2026-11-19T00:00:00.000Z');
  });

  it('covers whole custom days in the workspace zone and ignores a missing end', () => {
    expect(dateRangeFor('custom', { from: '2026-11-02', to: '2026-11-04' }, 'Asia/Kolkata', now)).toEqual({
      from: '2026-11-01T18:30:00.000Z', to: '2026-11-04T18:29:59.999Z',
    });
    expect(dateRangeFor('custom', { from: '2026-11-02', to: '' }, 'Asia/Kolkata', now).to).toBeNull();
    expect(dateRangeFor('custom', { from: 'bad', to: 'bad' }, 'Asia/Kolkata', now)).toEqual({ from: null, to: null });
    expect(dateRangeFor('any', { from: '2026-11-02', to: '2026-11-04' }, 'Asia/Kolkata', now)).toEqual({ from: null, to: null });
  });

  it('follows New York across the daylight saving change', () => {
    // 1 Nov 2026 is 25 hours long there: midnight is EDT (04:00 UTC), the next midnight EST (05:00 UTC).
    expect(dateRangeFor('custom', { from: '2026-11-01', to: '2026-11-01' }, 'America/New_York', now)).toEqual({
      from: '2026-11-01T04:00:00.000Z', to: '2026-11-02T04:59:59.999Z',
    });
    // Last 7 days from 19 Nov (EST) starts on 13 Nov, after the change.
    expect(dateRangeFor('d7', { from: '', to: '' }, 'America/New_York', now).from).toBe('2026-11-13T05:00:00.000Z');
    // Spring forward: 8 Mar 2026 starts in EST and ends in EDT (23 hours).
    expect(dateRangeFor('custom', { from: '2026-03-08', to: '2026-03-08' }, 'America/New_York', now)).toEqual({
      from: '2026-03-08T05:00:00.000Z', to: '2026-03-09T03:59:59.999Z',
    });
  });
});
