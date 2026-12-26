import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { externalBookingsEnabled } from './config';
import { mapCalendlyInvitee, verifyCalendlySignature } from './calendly';

const KEY = 'k'.repeat(64);
const NOW = 1_800_000_000_000;
const RAW = Buffer.from('{"event":"invitee.created","name":"Ünï"}');
const sign = (t: number, raw = RAW, key = KEY) => `t=${t},v1=${createHmac('sha256', key).update(`${t}.`).update(raw).digest('hex')}`;
const URI = 'https://api.calendly.com/scheduled_events/E1/invitees/I1';
const none = { phoneField: null, defaultCountryCode: null };
const body = (payload: Record<string, unknown> = {}, event = 'invitee.created') => ({
  event,
  payload: {
    uri: URI, name: 'Asha Rao', email: 'asha@example.com', old_invitee: null, rescheduled: false, text_reminder_number: '+91 98765 43210',
    questions_and_answers: [{ question: 'Your WhatsApp number', answer: '+91 98765 43211' }, { question: 'Company', answer: 'Acme' }],
    scheduled_event: { name: 'Intro call', start_time: '2027-03-20T04:30:00.000000Z', end_time: '2027-03-20T05:00:00.000000Z',
      location: { type: 'zoom', join_url: 'https://zoom.us/j/1' } },
    ...payload,
  },
});

describe('EXTERNAL_BOOKINGS_ENABLED', () => {
  it("is on only for exactly 'true'", () => {
    expect([undefined, '', '1', 'TRUE', 'true ', 'true'].map((v) => externalBookingsEnabled({ EXTERNAL_BOOKINGS_ENABLED: v })))
      .toEqual([false, false, false, false, false, true]);
  });
});

describe('verifyCalendlySignature', () => {
  const t = NOW / 1000;
  it('accepts the signature of the exact bytes', () => {
    expect(verifyCalendlySignature(sign(t), RAW, KEY, NOW)).toBe(true);
  });
  it('refuses another key, other bytes, an old or future time, and an empty key', () => {
    expect(verifyCalendlySignature(sign(t, RAW, 'other'), RAW, KEY, NOW)).toBe(false);
    expect(verifyCalendlySignature(sign(t), Buffer.from('{}'), KEY, NOW)).toBe(false);
    expect(verifyCalendlySignature(sign(t - 301), RAW, KEY, NOW)).toBe(false);
    expect(verifyCalendlySignature(sign(t + 301), RAW, KEY, NOW)).toBe(false);
    expect(verifyCalendlySignature(sign(t, RAW, ''), RAW, '', NOW)).toBe(false);
  });
  it.each([null, '', 'garbage', 't=1', 'v1=00', `t=abc,v1=${'0'.repeat(64)}`, `t=${t},v1=zz`, `t=${t},v1=${'0'.repeat(63)}`, 'x'.repeat(600)])(
    'refuses the header %j without throwing', (header) => {
      expect(verifyCalendlySignature(header, RAW, KEY, NOW)).toBe(false);
    });
});

describe('mapCalendlyInvitee', () => {
  it('maps a booking', () => {
    expect(mapCalendlyInvitee(body(), none)).toEqual({
      kind: 'booked', externalId: URI, previousExternalId: null, rescheduled: false, startAt: new Date('2027-03-20T04:30:00Z'),
      endAt: new Date('2027-03-20T05:00:00Z'), serviceName: 'Intro call', meetingUrl: 'https://zoom.us/j/1', phoneDigits: '919876543210',
      phoneGiven: true, name: 'Asha Rao', email: 'asha@example.com',
    });
  });
  it('carries the replaced booking of a reschedule, and marks its cancel as a move', () => {
    const old = 'https://api.calendly.com/scheduled_events/E0/invitees/I0';
    expect(mapCalendlyInvitee(body({ old_invitee: old }), none)).toMatchObject({ kind: 'booked', previousExternalId: old });
    expect(mapCalendlyInvitee(body({ rescheduled: true, old_invitee: old }, 'invitee.canceled'), none))
      .toMatchObject({ kind: 'cancelled', rescheduled: true, previousExternalId: null });
    expect(mapCalendlyInvitee(body({}, 'invitee.canceled'), none)).toMatchObject({ kind: 'cancelled', rescheduled: false });
  });
  it('finds the phone number: the chosen question only, else the reminder number, else a phone question', () => {
    const phone = (payload: Record<string, unknown>, phoneField: string | null = null, defaultCountryCode: string | null = null) => {
      const m = mapCalendlyInvitee(body(payload), { phoneField, defaultCountryCode });
      return 'phoneDigits' in m ? [m.phoneDigits, m.phoneGiven] : null;
    };
    expect(phone({}, ' your whatsapp NUMBER ')).toEqual(['919876543211', true]);
    expect(phone({}, 'Mobile')).toEqual([null, false]);
    expect(phone({ text_reminder_number: null })).toEqual(['919876543211', true]);
    expect(phone({ text_reminder_number: null, questions_and_answers: 'x' })).toEqual([null, false]);
    expect(phone({ text_reminder_number: 'call me' })).toEqual([null, true]);
    expect(phone({ text_reminder_number: '98765 43210' }, null, '91')).toEqual(['919876543210', true]);
  });
  it('ignores other events, needs an id, and never guesses a time without an offset', () => {
    expect(mapCalendlyInvitee(body({}, 'routing_form_submission.created'), none)).toEqual({ kind: 'ignore' });
    for (const uri of [undefined, 7, 'https://evil.example/x', `https://api.calendly.com/${'a'.repeat(300)}`])
      expect(mapCalendlyInvitee(body({ uri }), none)).toEqual({ kind: 'skip', reason: 'no_id' });
    for (const start_time of [undefined, '2027-03-20T04:30:00', 'tomorrow', '1999-01-01T00:00:00Z'])
      expect(mapCalendlyInvitee(body({ scheduled_event: { start_time } }), none)).toMatchObject({ kind: 'booked', startAt: null });
    expect(mapCalendlyInvitee({ event: 'invitee.created', payload: [] }, none)).toEqual({ kind: 'skip', reason: 'no_id' });
  });
  it('drops an address that is not https, a bad email and NUL characters', () => {
    expect(mapCalendlyInvitee(body({ email: 'nope', name: 'A\0b', scheduled_event: { location: { join_url: 'javascript:alert(1)' } } }), none))
      .toMatchObject({ email: null, name: 'Ab', meetingUrl: null });
  });
});
