import { describe, expect, it } from 'vitest';
import { googleCalendarConfig, googleCalendarStatus } from './config';

const full = { GOOGLE_CALENDAR_ENABLED: 'true', GOOGLE_CALENDAR_CLIENT_ID: 'id', GOOGLE_CALENDAR_CLIENT_SECRET: 's3', APP_URL: 'https://app.test/' };
const env = (over: Record<string, string | undefined> = {}) => ({ ...full, ...over }) as unknown as NodeJS.ProcessEnv;

describe('Google Calendar switch', () => {
  it('is on only for exactly "true" with both client values', () => {
    expect(googleCalendarConfig(env())).toEqual({ clientId: 'id', clientSecret: 's3', redirectUri: 'https://app.test/api/integrations/google-calendar/callback' });
    for (const value of [undefined, '', '1', 'TRUE', 'yes']) {
      expect(googleCalendarConfig(env({ GOOGLE_CALENDAR_ENABLED: value }))).toBeNull();
      expect(googleCalendarStatus(env({ GOOGLE_CALENDAR_ENABLED: value }))).toEqual({ enabled: false, reason: 'flag_off' });
    }
    for (const key of ['GOOGLE_CALENDAR_CLIENT_ID', 'GOOGLE_CALENDAR_CLIENT_SECRET', 'APP_URL'])
      expect(googleCalendarStatus(env({ [key]: ' ' })), key).toEqual({ enabled: false, reason: 'not_configured' });
  });

  it('takes its own redirect address when one is set', () => {
    expect(googleCalendarConfig(env({ GOOGLE_CALENDAR_REDIRECT_URI: 'https://x.test/cb' }))?.redirectUri).toBe('https://x.test/cb');
    expect(googleCalendarConfig(env({ GOOGLE_CALENDAR_REDIRECT_URI: 'x.test/cb' }))).toBeNull();
  });
});
