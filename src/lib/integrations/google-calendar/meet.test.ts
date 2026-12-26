// Backlog 330 c: what counts as our Meet link, and what is asked of Google. The flow is in meet.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { meetLinksEnabled } from './config';
import { meetLink, meetRequest, readMeet } from './meet';

const video = (uri: unknown) => ({ conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+1-000' }, { entryPointType: 'video', uri }] } });

describe('Google Meet links', () => {
  it('are on only for exactly "true", and only with the calendar itself', () => {
    const env = { GOOGLE_MEET_LINKS_ENABLED: 'true', GOOGLE_CALENDAR_ENABLED: 'true', GOOGLE_CALENDAR_CLIENT_ID: 'id', GOOGLE_CALENDAR_CLIENT_SECRET: 's', APP_URL: 'https://app.test' };
    expect(meetLinksEnabled(env)).toBe(true);
    for (const off of [{ GOOGLE_MEET_LINKS_ENABLED: 'TRUE' }, { GOOGLE_MEET_LINKS_ENABLED: undefined }, { GOOGLE_CALENDAR_ENABLED: '' }, { GOOGLE_CALENDAR_CLIENT_SECRET: '' }])
      expect(meetLinksEnabled({ ...env, ...off })).toBe(false);
  });

  it('accepts only an address on meet.google.com', () => {
    expect(meetLink('https://meet.google.com/abc-defg-hij?authuser=0#x')).toBe('https://meet.google.com/abc-defg-hij');
    for (const bad of ['http://meet.google.com/abc-defg-hij', 'https://meet.google.com.evil.example/abc', 'https://evil.example/meet.google.com/abc',
      'https://meet.google.com@evil.example/abc', 'https://u:p@meet.google.com/abc', 'https://meet.google.com:8443/abc', 'https://meet.google.com/', 'javascript:alert(1)', '', null, 7])
      expect(meetLink(bad), String(bad)).toBeNull();
  });

  it('reads a link, a request still running or refused, another meeting, or nothing', () => {
    const request = (statusCode: string) => ({ conferenceData: { createRequest: { requestId: 'r1', status: { statusCode } } } });
    expect(readMeet(video('https://meet.google.com/abc-defg-hij'))).toEqual({ kind: 'link', link: 'https://meet.google.com/abc-defg-hij' });
    expect(readMeet({ hangoutLink: 'https://meet.google.com/abc-defg-hij' })).toMatchObject({ kind: 'link' });
    expect(readMeet(video('https://zoom.example/j/1'))).toEqual({ kind: 'other' });
    expect(readMeet(request('pending'))).toEqual({ kind: 'pending', requestId: 'r1' });
    expect(readMeet(request('success'))).toEqual({ kind: 'pending', requestId: 'r1' });
    expect(readMeet(request('failure'))).toEqual({ kind: 'refused', requestId: 'r1' });
    for (const none of [{}, null, { conferenceData: {} }]) expect(readMeet(none)).toEqual({ kind: 'none' });
  });

  it('asks for a room and nothing else, the same way every time', () => {
    expect(meetRequest('abcg0', 2)).toEqual({ method: 'PATCH', path: '/calendars/primary/events/abcg0?conferenceDataVersion=1&sendUpdates=none',
      body: { conferenceData: { createRequest: { requestId: 'abcg0m2', conferenceSolutionKey: { type: 'hangoutsMeet' } } } } });
  });
});
