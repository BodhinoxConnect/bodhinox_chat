import { describe, expect, it } from 'vitest';

import { mapZohoBooking } from './zoho';

const none = { phoneField: null, defaultCountryCode: null };
const booking = {
  booking_id: '#SM-00012', service_name: 'Consultation', iso_start_time: '2027-03-20T10:00:00+05:30', iso_end_time: '2027-03-20T10:30:00+05:30',
  customer_name: 'Asha', customer_email: 'asha@example.com', customer_contact_no: '+919876543210', join_link: 'https://meet.zoho.com/x',
  customer_more_info: { WhatsApp: '9876543211' },
};

describe('mapZohoBooking', () => {
  it('maps a booking, wrapped, flat, or as JSON text', () => {
    const expected = {
      kind: 'booked', externalId: '#SM-00012', previousExternalId: null, rescheduled: false, startAt: new Date('2027-03-20T04:30:00Z'),
      endAt: new Date('2027-03-20T05:00:00Z'), serviceName: 'Consultation', meetingUrl: 'https://meet.zoho.com/x', phoneDigits: '919876543210',
      phoneGiven: true, name: 'Asha', email: 'asha@example.com',
    };
    expect(mapZohoBooking({ event: 'booked', booking }, null, none)).toEqual(expected);
    // Only a move, or a post without an event, may give a known booking a new time.
    expect(mapZohoBooking({ booking: JSON.stringify(booking) }, 'rescheduled', none)).toEqual({ ...expected, kind: 'upsert' });
    expect(mapZohoBooking(booking, null, none)).toEqual({ ...expected, kind: 'upsert' });
  });
  it('reads a cancel from the event, else from the status; an event we do not know is skipped', () => {
    const kind = (body: Record<string, unknown>, query: string | null = null) => mapZohoBooking(body, query, none);
    expect(kind({ event: 'Cancelled', booking })).toMatchObject({ kind: 'cancelled' });
    expect(kind({ booking }, 'canceled')).toMatchObject({ kind: 'cancelled' });
    expect(kind({ booking: { ...booking, status: 'cancel' } })).toMatchObject({ kind: 'cancelled' });
    expect(kind({ event: 'booked', booking: { ...booking, status: 'cancel' } })).toMatchObject({ kind: 'booked' });
    expect(kind({ event: 'completed', booking })).toEqual({ kind: 'skip', reason: 'unknown_event' });
  });
  it('needs an id, refuses a time without an offset, and uses the chosen question', () => {
    expect(mapZohoBooking({ booking: { ...booking, booking_id: '' } }, null, none)).toEqual({ kind: 'skip', reason: 'no_id' });
    expect(mapZohoBooking({ booking: { ...booking, booking_id: 'x'.repeat(201) } }, null, none)).toEqual({ kind: 'skip', reason: 'no_id' });
    expect(mapZohoBooking({ booking: { ...booking, iso_start_time: '20-Mar-2027 10:00:00' } }, null, none)).toMatchObject({ startAt: null });
    expect(mapZohoBooking({ booking }, null, { phoneField: 'WhatsApp', defaultCountryCode: '91' })).toMatchObject({ phoneDigits: '919876543211' });
    expect(mapZohoBooking({ booking }, null, { phoneField: 'Other', defaultCountryCode: '91' })).toMatchObject({ phoneDigits: null, phoneGiven: false });
  });
});
