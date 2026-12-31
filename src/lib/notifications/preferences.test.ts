import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_CHATS_NOTIFICATION_EVENTS, CALL_NOTIFICATION_EVENTS, NOTIFICATION_EVENTS } from '@/lib/inbox/notify';
import { emailDigestAvailable, mergePreferences, NotificationPreferenceError, parsePreferenceUpdate, visibleNotificationEvents } from './preferences';

// With WHATSAPP_CALLING_ENABLED and NOTIFY_ALL_CHATS_ENABLED off (the default) their events are not listed: the list is
// exactly the one before v2.0-a and v1.1-l.
const without = (...hidden: (readonly string[])[]) => NOTIFICATION_EVENTS.filter((e) => !hidden.some((list) => list.includes(e)));
const PRE_CALLING_EVENTS = without(CALL_NOTIFICATION_EVENTS, ALL_CHATS_NOTIFICATION_EVENTS, ['conversation_assigned', 'template_approved', 'automation_summary', 'task_due', 'hot_lead']);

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

describe('template approved alert (v1.3-b)', () => {
  it('is listed only while its switch is on', () => {
    expect(visibleNotificationEvents({})).not.toContain('template_approved');
    expect(visibleNotificationEvents({ TEMPLATE_APPROVAL_AUTOSEND_ENABLED: 'true' })).toContain('template_approved');
  });
});

describe('assignment alert (A03 236)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const update = (in_app: boolean) => parsePreferenceUpdate({ preferences: [{ event: 'conversation_assigned', in_app, email: true, push: true }] });

  it('is hidden and refused while its switch is not exactly "true"', () => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', value);
      expect(mergePreferences([{ event: 'conversation_assigned', in_app: true, email: true, push: true }]).map((p) => p.event)).toEqual(PRE_CALLING_EVENTS);
      expect(() => update(true)).toThrow('Unknown notification event.');
    }
  });

  it('has email and push off until chosen, and in-app always on', () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    const row = (stored: Parameters<typeof mergePreferences>[0]) => mergePreferences(stored).find((p) => p.event === 'conversation_assigned');
    expect(row([])).toEqual({ event: 'conversation_assigned', in_app: true, email: false, push: false });
    expect(row([{ event: 'conversation_assigned', in_app: false, email: true, push: false }])).toEqual({ event: 'conversation_assigned', in_app: true, email: true, push: false });
    expect(update(false)).toEqual([{ event: 'conversation_assigned', in_app: true, email: true, push: true }]);
  });
});

describe('task reminders (v1.3-h)', () => {
  it('are listed only while the switch is exactly "true"', () => {
    expect(visibleNotificationEvents({})).not.toContain('task_due');
    expect(visibleNotificationEvents({ TASKS_ON_LEADS_ENABLED: '1' })).not.toContain('task_due');
    expect(visibleNotificationEvents({ TASKS_ON_LEADS_ENABLED: 'true' })).toContain('task_due');
  });
  it('also carry the customer ticket alerts (v2.2-e)', () => {
    expect(visibleNotificationEvents({ CUSTOMER_TICKETS_ENABLED: '1' })).not.toContain('task_due');
    expect(visibleNotificationEvents({ CUSTOMER_TICKETS_ENABLED: 'true' })).toContain('task_due');
  });
});

describe('hot leads (v3.4-a)', () => {
  it('are listed only while the switch is exactly "true": in the app, no push, no email until the member chooses', () => {
    expect(visibleNotificationEvents({ AI_HOT_LEADS_ENABLED: '1' })).not.toContain('hot_lead');
    expect(visibleNotificationEvents({ AI_HOT_LEADS_ENABLED: 'true' })).toContain('hot_lead');
    vi.stubEnv('AI_HOT_LEADS_ENABLED', 'true');
    expect(mergePreferences([]).find((p) => p.event === 'hot_lead')).toEqual({ event: 'hot_lead', in_app: true, email: false, push: false });
    vi.unstubAllEnvs();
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
    expect(mergePreferences([{ event: 'incoming_call', in_app: false, email: true }]).map((p) => p.event)).toEqual(PRE_CALLING_EVENTS);
    expect(() => parsePreferenceUpdate({ preferences: [{ event: 'incoming_call', in_app: true, email: false }] }))
      .toThrow('Unknown notification event.');
  });

  it('are listed with defaults while it is on', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    const merged = mergePreferences([]);
    expect(merged.map((p) => p.event)).toEqual(without(ALL_CHATS_NOTIFICATION_EVENTS, ['conversation_assigned', 'template_approved', 'automation_summary', 'task_due', 'hot_lead']));
    expect(merged.find((p) => p.event === 'missed_call')).toEqual({ event: 'missed_call', in_app: true, email: false, push: false });
    expect(parsePreferenceUpdate({ preferences: [{ event: 'incoming_call', in_app: true, email: false }] }))
      .toEqual([{ event: 'incoming_call', in_app: true, email: false }]);
  });
});

it('lists the own AI key alert (v1.3-c): in-app on, email and push off, and choosable', () => {
  expect(mergePreferences([]).find((p) => p.event === 'ai_key_failing')).toEqual({ event: 'ai_key_failing', in_app: true, email: false, push: false });
  expect(parsePreferenceUpdate({ preferences: [{ event: 'ai_key_failing', in_app: true, email: true }] })).toEqual([{ event: 'ai_key_failing', in_app: true, email: true }]);
});

it('lists the failed automations summary (v1.3-d) only while its switch is exactly on', () => {
  const update = () => parsePreferenceUpdate({ preferences: [{ event: 'automation_summary', in_app: true, email: true }] });
  expect(visibleNotificationEvents({ AUTOMATION_FAILURE_SUMMARY_ENABLED: 'TRUE' })).not.toContain('automation_summary');
  vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', '');
  expect(mergePreferences([]).map((p) => p.event)).not.toContain('automation_summary');
  expect(update).toThrow('Unknown notification event.');
  vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', 'true');
  expect(mergePreferences([]).at(-1)).toEqual({ event: 'automation_summary', in_app: true, email: false, push: false });
  expect(update()).toEqual([{ event: 'automation_summary', in_app: true, email: true }]);
  vi.unstubAllEnvs();
});

describe('all-chats events (v1.1-l)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const update = (event: string) => parsePreferenceUpdate({ preferences: [{ event, in_app: true, email: false, push: true }] });

  it('are hidden and refused while the switch is off', () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', '');
    const listed = mergePreferences([{ event: 'new_lead', in_app: true, email: true, push: true }]).map((p) => p.event);
    for (const event of ALL_CHATS_NOTIFICATION_EVENTS) {
      expect(listed).not.toContain(event);
      expect(() => update(event)).toThrow('Unknown notification event.');
    }
  });

  it('are listed after assigned_message, all off, while it is on', () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    const merged = mergePreferences([]);
    expect(merged.slice(0, 3).map((p) => p.event)).toEqual(['assigned_message', 'new_message_any', 'new_lead']);
    for (const pref of merged.slice(1, 3)) expect(pref).toMatchObject({ in_app: false, email: false, push: false });
    expect(update('new_lead')).toEqual([{ event: 'new_lead', in_app: true, email: false, push: true }]);
  });

  it('and the calling events each follow their own switch', () => {
    for (const calling of ['', 'true']) for (const all of ['', 'true'])
      expect(visibleNotificationEvents({ WHATSAPP_CALLING_ENABLED: calling, NOTIFY_ALL_CHATS_ENABLED: all }))
        .toEqual(without(calling ? [] : CALL_NOTIFICATION_EVENTS, all ? [] : ALL_CHATS_NOTIFICATION_EVENTS, ['conversation_assigned', 'template_approved', 'automation_summary', 'task_due', 'hot_lead']));
  });
});
