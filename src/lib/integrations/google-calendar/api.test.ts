import { describe, expect, it, vi } from 'vitest';
import { buildEventBody, buildFreeBusyBody, calendarCall, eventId, eventsPath, parseBusy } from './api';
import { BUSY_MAX_BLOCKS } from './config';

const ID = '0F8FAD5B-D9CB-469F-A165-70867728950E';

describe('Google Calendar requests', () => {
  it('fixes the event id by appointment and generation, in the characters Google allows', () => {
    expect(eventId(ID, 0)).toBe('0f8fad5bd9cb469fa16570867728950eg0');
    expect(eventId(ID, 12)).toMatch(/^[a-v0-9]{5,1024}$/);
  });

  it('sends the service, the time and a link, and nothing about the customer', () => {
    const appt = { id: ID, service_name: 'Consult', start_at: new Date('2027-01-04T05:30:00Z'), end_at: new Date('2027-01-04T06:00:00Z'), timezone: 'Asia/Kolkata',
      contact_name: 'Asha', phone: '919' };
    expect(buildEventBody(appt, 'https://app.test/', 'Booked')).toEqual({
      summary: 'Consult', description: `Booked\nhttps://app.test/appointments?id=${ID}`,
      start: { dateTime: '2027-01-04T05:30:00.000Z', timeZone: 'Asia/Kolkata' }, end: { dateTime: '2027-01-04T06:00:00.000Z', timeZone: 'Asia/Kolkata' },
      extendedProperties: { private: { bodhinox_appointment_id: ID } },
    });
    expect(buildFreeBusyBody(new Date(0), new Date(1000)).items).toEqual([{ id: 'primary' }]);
  });

  it('calls only the calendar API and keeps Google\'s words out of the error', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'me@gmail.example', errors: [{ reason: 'rateLimitExceeded' }] } }), { status: 403 }));
    const error = await calendarCall('tok', { method: 'GET', path: eventsPath('abc') }, 1000, fetcher).catch((e) => e);
    expect(error).toMatchObject({ status: 403, reason: 'rateLimitExceeded' });
    expect(String(error)).not.toContain('gmail');
    expect(String((fetcher.mock.calls as unknown[][])[0][0])).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events/abc');
    for (const path of ['/../../oauth', 'events']) await expect(calendarCall('tok', { method: 'GET', path }, 1000, fetcher)).rejects.toThrow('refused');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('parseBusy', () => {
  const answer = (primary: unknown) => ({ calendars: { primary } });

  it('sorts the blocks, reads offsets and drops malformed ones', () => {
    expect(parseBusy(answer({ busy: [{ start: '2027-01-04T12:00:00+05:30', end: '2027-01-04T13:00:00+05:30' },
      { start: '2027-01-04T01:00:00Z', end: '2027-01-04T02:00:00Z' }, { start: 'x', end: 'y' }, null, { start: '2027-01-04T03:00:00Z', end: '2027-01-04T03:00:00Z' }] })))
      .toEqual({ failed: false, coveredTo: null, blocks: [[Date.parse('2027-01-04T01:00:00Z'), Date.parse('2027-01-04T02:00:00Z')],
        [Date.parse('2027-01-04T06:30:00Z'), Date.parse('2027-01-04T07:30:00Z')]] });
  });

  it('never takes an error for an empty calendar', () => {
    for (const bad of [null, {}, answer(undefined), answer({}), answer({ busy: [], errors: [{ reason: 'notFound' }] })]) expect(parseBusy(bad).failed).toBe(true);
    expect(parseBusy(answer({ busy: [] }))).toEqual({ blocks: [], failed: false, coveredTo: null });
  });

  it('says up to where it knows when there are too many blocks', () => {
    const busy = Array.from({ length: BUSY_MAX_BLOCKS + 5 }, (_, i) => ({ start: new Date(i * 7200_000).toISOString(), end: new Date(i * 7200_000 + 1000).toISOString() }));
    const parsed = parseBusy(answer({ busy }));
    expect(parsed.blocks).toHaveLength(BUSY_MAX_BLOCKS);
    expect(parsed.coveredTo).toBe(BUSY_MAX_BLOCKS * 7200_000);
  });
});
