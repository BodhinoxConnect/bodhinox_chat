import { describe, expect, it } from 'vitest';
import { ticketDueAt } from '@/components/customer-tickets/ticket-dialog';
import { wholeDayAlertAt } from './due-alert';

describe('wholeDayAlertAt (v2.2-e)', () => {
  // The last two days are the ones the clocks change on.
  it.each([['2027-03-05', 'Asia/Kolkata', '2027-03-05T03:30:00.000Z'], ['2027-03-05', 'UTC', '2027-03-05T09:00:00.000Z'],
    ['2027-03-14', 'America/New_York', '2027-03-14T13:00:00.000Z'], ['2027-11-07', 'America/New_York', '2027-11-07T14:00:00.000Z']])(
    'a day picked in the ticket dialog (%s, %s) is alerted at 09:00 there', (day, zone, at) => {
      expect(wholeDayAlertAt(new Date(ticketDueAt(day, zone) as string), zone)?.toISOString()).toBe(at);
    });
  it('an exact time keeps the hour before', () => {
    expect(wholeDayAlertAt(new Date('2027-03-05T10:00:00Z'), 'Asia/Kolkata')).toBeNull();
    // The end of a UTC day is not the end of a day in India.
    expect(wholeDayAlertAt(new Date('2027-03-05T23:59:00Z'), 'Asia/Kolkata')).toBeNull();
  });
});
