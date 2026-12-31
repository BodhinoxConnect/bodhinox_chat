import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  get: vi.fn(),
  save: vi.fn(),
  rate: vi.fn(() => ({ success: true })),
  member: vi.fn(),
  writeQuiet: vi.fn(),
  writePreview: vi.fn(),
  policy: vi.fn(),
  sound: vi.fn(),
  push: { on: false, available: false },
}));
vi.mock('@/lib/settings/member-preferences', () => ({
  getMemberPreferences: mocks.member,
  writeQuietHours: mocks.writeQuiet,
  writePushPreview: mocks.writePreview,
}));
vi.mock('@/lib/notifications/push-preview', () => ({ pushPreviewEnabled: () => mocks.push.on, getPushPreviewPolicy: mocks.policy }));
vi.mock('@/lib/notifications/web-push', () => ({ webPushAvailable: () => mocks.push.available }));
vi.mock('@/lib/notifications/member-alert-defaults', () => ({ loadMessageSoundApplyingDefaults: mocks.sound }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: mocks.getCurrentAccount,
  toErrorResponse: (error: { status?: number }) => Response.json({ error: 'Denied' }, { status: error.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.rate,
  rateLimitResponse: () => Response.json({ error: 'Slow down' }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));
vi.mock('@/lib/notifications/preferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/notifications/preferences')>()),
  getNotificationPreferences: mocks.get,
  saveNotificationPreferences: mocks.save,
  emailDigestAvailable: () => false,
}));

import { GET, PUT } from './route';

const ctx = { accountId: 'tenant-a', userId: 'user-a', role: 'viewer', db: {}, account: { id: 'tenant-a', name: 'A' } };
const prefs = [{ event: 'mention', in_app: true, email: false }];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCurrentAccount.mockResolvedValue(ctx);
  mocks.get.mockResolvedValue(prefs);
  mocks.save.mockResolvedValue(prefs);
  mocks.rate.mockReturnValue({ success: true });
  mocks.member.mockResolvedValue({ language: null, quiet_hours: { enabled: true, start: 1320, end: 420, time_zone: 'Asia/Kolkata', allow_mentions: true }, push_preview: true });
  mocks.policy.mockResolvedValue(false);
  mocks.push.on = false;
  mocks.push.available = false;
});
const NO_PREVIEW = { available: false, enabled: false, forbidden: false, can_manage: false };
const QUIET_VIEW = { enabled: true, start: '22:00', end: '07:00', time_zone: 'Asia/Kolkata', allow_mentions: true };
const put = (body: unknown) => new Request('http://local.test/api/notifications/preferences', { method: 'PUT', body: JSON.stringify(body) });

it('returns the caller’s own preferences, privately, with email availability', async () => {
  const response = await GET();
  expect(await response.json()).toEqual({ preferences: prefs, email_available: false, push_available: false, quiet_hours: QUIET_VIEW, push_preview: NO_PREVIEW });
  expect(mocks.policy).not.toHaveBeenCalled();
  expect(response.headers.get('Cache-Control')).toContain('private');
  expect(mocks.get).toHaveBeenCalledWith({ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' });
});

it('lets any member save their own preferences, scoped to the session identity', async () => {
  const response = await PUT(put({ preferences: [{ event: 'mention', in_app: false, email: true }] }));
  expect(response.status).toBe(200);
  expect(mocks.save).toHaveBeenCalledWith(
    { accountId: 'tenant-a', userId: 'user-a', role: 'viewer' },
    [{ event: 'mention', in_app: false, email: true }],
    undefined,
  );
});

it('saves quiet hours in the same transaction as the preferences, for the session member only', async () => {
  const tx = {};
  mocks.save.mockImplementation(async (_ctx: unknown, _updates: unknown, extra?: (t: unknown) => Promise<void>) => { await extra?.(tx); return prefs; });
  const response = await PUT(put({ preferences: prefs, quiet_hours: { enabled: true, start: '22:30', end: '06:00', time_zone: 'Asia/Kolkata', allow_mentions: false } }));
  expect(response.status).toBe(200);
  expect(mocks.writeQuiet).toHaveBeenCalledWith(tx, 'tenant-a', 'user-a',
    { enabled: true, start: 1350, end: 360, time_zone: 'Asia/Kolkata', allow_mentions: false });
});

it.each([
  { enabled: true, start: '22:00', end: '22:00', time_zone: 'UTC', allow_mentions: true },
  { enabled: true, start: '25:00', end: '07:00', time_zone: 'UTC', allow_mentions: true },
  { enabled: true, start: '22:00', end: '07:00', time_zone: 'Not/AZone', allow_mentions: true },
  { enabled: true, start: '22:00', end: '07:00', time_zone: 'UTC', allow_mentions: true, user_id: 'other' },
])('rejects invalid quiet hours %j without writing', async (quiet_hours) => {
  const response = await PUT(put({ preferences: prefs, quiet_hours }));
  expect(response.status).toBe(400);
  expect(mocks.save).not.toHaveBeenCalled();
});

it('rejects an invalid body without writing', async () => {
  const response = await PUT(put({ preferences: [{ event: 'mention', in_app: true, email: true, user_id: 'other' }] }));
  expect(response.status).toBe(400);
  expect(mocks.save).not.toHaveBeenCalled();
});

afterEach(() => vi.unstubAllEnvs());
it.each(['new_message_any', 'new_lead'])('answers 400 for %s while NOTIFY_ALL_CHATS_ENABLED is off and saves it while on (v1.1-l)', async (event) => {
  const body = { preferences: [{ event, in_app: true, email: false, push: true }] };
  vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', '');
  expect((await PUT(put(body))).status).toBe(400);
  expect(mocks.save).not.toHaveBeenCalled();
  vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
  expect((await PUT(put(body))).status).toBe(200);
  expect(mocks.save).toHaveBeenCalledOnce();
});

it('does not read or write without a session', async () => {
  mocks.getCurrentAccount.mockRejectedValue({ status: 401 });
  expect((await GET()).status).toBe(401);
  expect((await PUT(put({ preferences: prefs }))).status).toBe(401);
  expect(mocks.get).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

it('rate-limits saves', async () => {
  mocks.rate.mockReturnValue({ success: false });
  expect((await PUT(put({ preferences: prefs }))).status).toBe(429);
  expect(mocks.save).not.toHaveBeenCalled();
});

it('ignores the push preview choice while the switch is off', async () => {
  for (const push_preview of [true, 'yes']) {
    const response = await PUT(put({ preferences: prefs, push_preview }));
    expect(response.status).toBe(200);
    expect((await response.json()).push_preview).toEqual(NO_PREVIEW);
  }
  expect(mocks.save.mock.calls.map((call) => call[2])).toEqual([undefined, undefined]);
});

it('saves the push preview choice with quiet hours in one transaction, for the session member only', async () => {
  mocks.push.on = mocks.push.available = true;
  const tx = {};
  mocks.save.mockImplementation(async (_ctx: unknown, _updates: unknown, extra?: (t: unknown) => Promise<void>) => { await extra?.(tx); return prefs; });
  const response = await PUT(put({ preferences: prefs, push_preview: true,
    quiet_hours: { enabled: true, start: '22:30', end: '06:00', time_zone: 'UTC', allow_mentions: false } }));
  expect(response.status).toBe(200);
  expect(mocks.writePreview).toHaveBeenCalledWith(tx, 'tenant-a', 'user-a', true);
  expect(mocks.writeQuiet).toHaveBeenCalledWith(tx, 'tenant-a', 'user-a', expect.anything());
  expect((await PUT(put({ preferences: prefs, push_preview: 'yes' }))).status).toBe(400);
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it.each([['owner', true], ['admin', true], ['agent', false], ['viewer', false]])('shows the workspace rule to %s (can manage: %s)', async (role, can_manage) => {
  mocks.push.on = mocks.push.available = true;
  mocks.policy.mockResolvedValue(true);
  mocks.getCurrentAccount.mockResolvedValue({ ...ctx, role });
  expect((await (await GET()).json()).push_preview).toEqual({ available: true, enabled: true, forbidden: true, can_manage });
});

it('names the instant alerts card only while INSTANT_ALERT_EMAIL_ENABLED is exactly true', async () => {
  for (const [value, expected] of [['', undefined], ['1', undefined], ['true', true]] as const) {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', value);
    for (const response of [await GET(), await PUT(put({ preferences: [{ event: 'mention', in_app: true, email: false }] }))])
      expect((await response.json()).instant_alerts).toBe(expected);
  }
  vi.unstubAllEnvs();
});

it('names the failure summary card only while AUTOMATION_FAILURE_SUMMARY_ENABLED is exactly true', async () => {
  for (const [value, expected] of [['', undefined], ['1', undefined], ['true', true]] as const) {
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', value);
    for (const response of [await GET(), await PUT(put({ preferences: [{ event: 'mention', in_app: true, email: false }] }))])
      expect((await response.json()).failure_summary).toBe(expected);
  }
  vi.unstubAllEnvs();
});

it('names the events whose in-app alert is always on only while INBOX_TEAM_TOOLS_ENABLED is exactly on (A03 236)', async () => {
  for (const [value, expected] of [['', undefined], ['1', undefined], ['true', ['conversation_assigned']]] as const) {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', value);
    for (const response of [await GET(), await PUT(put({ preferences: [{ event: 'mention', in_app: true, email: false }] }))])
      expect((await response.json()).in_app_fixed).toEqual(expected);
  }
  vi.unstubAllEnvs();
});

const readAndSave = async () => [await GET(), await PUT(put({ preferences: [{ event: 'mention', in_app: true, email: false }] }))];

it.each(['', '1', 'TRUE'])('neither reads nor names the message sound with MESSAGE_SOUND_ENABLED %j (v3.0-g)', async (value) => {
  vi.stubEnv('MESSAGE_SOUND_ENABLED', value);
  for (const response of await readAndSave()) expect(await response.json()).not.toHaveProperty('message_sound');
  expect(mocks.sound).not.toHaveBeenCalled();
});

it('answers with the message sound while the switch is on, applying defaults before the preferences are read', async () => {
  vi.stubEnv('MESSAGE_SOUND_ENABLED', 'true');
  mocks.sound.mockResolvedValue({ enabled: true, volume: 40 });
  for (const response of await readAndSave()) expect((await response.json()).message_sound).toEqual({ enabled: true, volume: 40 });
  expect(mocks.sound).toHaveBeenCalledWith({ accountId: 'tenant-a', userId: 'user-a', role: 'viewer' });
  expect(mocks.sound.mock.invocationCallOrder[0]).toBeLessThan(mocks.get.mock.invocationCallOrder[0]);
});

it('still answers when the message sound cannot be loaded, and logs a fixed text only', async () => {
  vi.stubEnv('MESSAGE_SOUND_ENABLED', 'true');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.sound.mockRejectedValue(new Error('secret detail'));
  for (const response of await readAndSave()) {
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('message_sound');
  }
  expect(log.mock.calls).toEqual([['[message-sound] load failed'], ['[message-sound] load failed']]);
  log.mockRestore();
});
