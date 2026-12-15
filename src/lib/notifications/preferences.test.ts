import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_NOTIFICATION_EVENTS, NOTIFICATION_EVENTS } from '@/lib/inbox/notify';
import { emailDigestAvailable, mergePreferences, NotificationPreferenceError, parsePreferenceUpdate, visibleNotificationEvents } from './preferences';

// With WHATSAPP_CALLING_ENABLED off (the default) the calling events are not listed: the list is exactly the one before v2.0-a.
const PRE_CALLING_EVENTS = NOTIFICATION_EVENTS.filter((e) => !(CALL_NOTIFICATION_EVENTS as readonly string[]).includes(e));

describe('mergePreferences', () => {
  it('lists every event, stored values over in-app-only defaults', () => {
    const merged = mergePreferences([{ event: 'mention', in_app: false, email: true }, { event: 'retired_event', in_app: true, email: true }]);
    expect(merged.map((p) => p.event)).toEqual(PRE_CALLING_EVENTS);
    expect(merged.find((p) => p.event === 'mention')).toEqual({ event: 'mention', in_app: false, email: true, push: false });
    expect(merged.find((p) => p.event === 'sla_breach')).toEqual({ event: 'sla_breach', in_app: true, email: false, push: false });
  });

  it('keeps a stored push switch and defaults push to off except number quality, automation failures and unassigned handoffs', () => {
    const merged = mergePreferences([{ event: 'mention', in_app: true, email: false, push: true }]);
    expect(merged.find((p) => p.event === 'mention')?.push).toBe(true);
    const defaultsOn = merged.filter((p) => p.push && p.event !== 'mention').map((p) => p.event);
    expect(defaultsOn).toEqual(['number_quality', 'flow_failed', 'handoff_unassigned']);
    expect(merged.map((p) => p.event)).toEqual(PRE_CALLING_EVENTS);
  });

  it('a stored push=false always wins over a default-on event', () => {
    const merged = mergePreferences([{ event: 'flow_failed', in_app: true, email: false, push: false },
      { event: 'number_quality', in_app: false, email: false, push: null },
      { event: 'handoff_unassigned', in_app: true, email: false, push: false }]);
    expect(merged.find((p) => p.event === 'flow_failed')?.push).toBe(false);
    expect(merged.find((p) => p.event === 'handoff_unassigned')?.push).toBe(false);
    expect(mergePreferences([]).find((p) => p.event === 'handoff_unassigned')).toEqual(
      { event: 'handoff_unassigned', in_app: true, email: false, push: true });
    // A stored row with no push value (older rows) still uses the event's default.
    expect(merged.find((p) => p.event === 'number_quality')).toMatchObject({ in_app: false, push: true });
  });
});

describe('parsePreferenceUpdate', () => {
  it('accepts known events with boolean switches', () => {
    expect(parsePreferenceUpdate({ preferences: [{ event: 'campaign_finished', in_app: true, email: true }] }))
      .toEqual([{ event: 'campaign_finished', in_app: true, email: true }]);
  });

  it('accepts an optional push switch and leaves it out when not sent', () => {
    expect(parsePreferenceUpdate({ preferences: [{ event: 'mention', in_app: true, email: false, push: true }] }))
      .toEqual([{ event: 'mention', in_app: true, email: false, push: true }]);
    expect(parsePreferenceUpdate({ preferences: [{ event: 'mention', in_app: true, email: false }] })[0]).not.toHaveProperty('push');
  });

  it.each([
    { preferences: [{ event: 'mention', in_app: true, email: true, push: 'yes' }] },
    null,
    {},
    { preferences: [] },
    { preferences: [{ event: 'everything', in_app: true, email: true }] },
    { preferences: [{ event: 'mention', in_app: 'yes', email: true }] },
    { preferences: [{ event: 'mention', in_app: true }] },
    { preferences: [{ event: 'mention', in_app: true, email: true, user_id: 'someone-else' }] },
    { preferences: [{ event: 'mention', in_app: true, email: true }, { event: 'mention', in_app: false, email: false }] },
    { preferences: Array.from({ length: NOTIFICATION_EVENTS.length + 1 }, () => ({ event: 'mention', in_app: true, email: true })) },
  ])('rejects %j', (body) => {
    expect(() => parsePreferenceUpdate(body)).toThrow(NotificationPreferenceError);
  });
});

describe('emailDigestAvailable', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('needs SMTP, a sender and an app URL', () => {
    process.env.SMTP_URL = 'smtp://x';
    process.env.AUTH_EMAIL_FROM = 'a@b.c';
    process.env.APP_URL = 'https://app.example.test';
    expect(emailDigestAvailable()).toBe(true);
    delete process.env.SMTP_URL;
    expect(emailDigestAvailable()).toBe(false);
  });
});

describe('calling events (v2.0-a)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('are hidden while the calling switch is off', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect(visibleNotificationEvents()).toEqual(PRE_CALLING_EVENTS);
    expect(PRE_CALLING_EVENTS.at(-1)).toBe('handoff_unassigned');
    expect(mergePreferences([{ event: 'incoming_call', in_app: false, email: true }]).map((p) => p.event)).toEqual(PRE_CALLING_EVENTS);
    expect(() => parsePreferenceUpdate({ preferences: [{ event: 'incoming_call', in_app: true, email: false }] }))
      .toThrow('Unknown notification event.');
  });

  it('are listed with defaults while it is on', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    const merged = mergePreferences([]);
    expect(merged.map((p) => p.event)).toEqual([...NOTIFICATION_EVENTS]);
    expect(merged.find((p) => p.event === 'missed_call')).toEqual({ event: 'missed_call', in_app: true, email: false, push: false });
    expect(parsePreferenceUpdate({ preferences: [{ event: 'incoming_call', in_app: true, email: false }] }))
      .toEqual([{ event: 'incoming_call', in_app: true, email: false }]);
  });
});
