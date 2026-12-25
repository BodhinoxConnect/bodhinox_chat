import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { createNotification, defaultPreference, isNotificationLink, ALL_CHATS_NOTIFICATION_EVENTS, NOTIFICATION_EVENTS, NOTIFICATION_TYPE_BY_EVENT, PUSH_DEFAULT_ON_EVENTS } from './notify';

const account = '11111111-1111-4111-8111-111111111111';
const alice = '22222222-2222-4222-8222-222222222222';
const bob = '33333333-3333-4333-8333-333333333333';
const carol = '44444444-4444-4444-8444-444444444444';

type Pref = { user_id: string; in_app: boolean; email: boolean; push?: boolean };
function fakeTx(prefs: Pref[], { duplicate = false } = {}) {
  const queries: unknown[][] = [];
  const writes: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push(values);
      const ids = values.find(Array.isArray) as string[];
      return prefs.filter((p) => ids.includes(p.user_id));
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      writes.push({ sql, values });
      return duplicate && sql.includes('INSERT INTO notifications(') ? 0 : 1;
    },
  } as unknown as TenantTransaction;
  return { tx, queries, writes };
}

const base = { accountId: account, event: 'mention' as const, title: 'Alice mentioned you', link: '/inbox?c=1' };

describe('createNotification', () => {
  it('inserts in-app rows and email entries according to preferences', async () => {
    const { tx, writes } = fakeTx([
      { user_id: bob, in_app: true, email: true },
      { user_id: carol, in_app: false, email: true },
    ]);
    const result = await createNotification(tx, { ...base, userIds: [bob, carol, bob], actorUserId: alice });
    expect(result).toEqual({ inApp: [bob], emailQueued: [bob, carol] });
    const notices = writes.filter((w) => w.sql.includes('INSERT INTO notifications('));
    expect(notices).toHaveLength(1);
    expect(notices[0].values).toContain('mention');
    const emails = writes.filter((w) => w.sql.includes('notification_email_queue'));
    expect(emails).toHaveLength(2);
    // Bob's email entry points at his notification; Carol's has none.
    expect(emails[0].values[3]).toBe(notices[0].values[0]);
    expect(emails[1].values[3]).toBeNull();
  });

  it('never notifies the actor and skips non-members', async () => {
    const { tx, queries, writes } = fakeTx([{ user_id: bob, in_app: true, email: false }]);
    const result = await createNotification(tx, { ...base, userIds: [alice, bob, carol, 'not-a-uuid'], actorUserId: alice });
    expect(queries[0]).toContainEqual([bob, carol]);
    expect(result.inApp).toEqual([bob]);
    expect(writes).toHaveLength(1);
  });

  it('does not queue email again for a deduplicated notification', async () => {
    const { tx, writes } = fakeTx([{ user_id: bob, in_app: true, email: true }], { duplicate: true });
    const result = await createNotification(tx, { ...base, userIds: [bob], dedupeKey: 'note:1' });
    expect(result).toEqual({ inApp: [], emailQueued: [] });
    expect(writes).toHaveLength(1);
  });

  it('queues a payload-free push entry only for members who turned push on', async () => {
    const { tx, writes } = fakeTx([
      { user_id: bob, in_app: true, email: false, push: true } as Pref,
      { user_id: carol, in_app: true, email: false } as Pref,
    ]);
    await createNotification(tx, { ...base, userIds: [bob, carol], dedupeKey: 'note:2' });
    const pushes = writes.filter((w) => w.sql.includes('notification_push_queue'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0].values).toContain(bob);
    expect(pushes[0].values).not.toContain(base.title);
    expect(pushes[0].values).toContain('note:2');
  });

  it('defaults push on only for number quality, automation failures and unassigned handoffs (a stored value wins in SQL)', async () => {
    expect(PUSH_DEFAULT_ON_EVENTS).toEqual(['number_quality', 'flow_failed', 'handoff_unassigned']);
    for (const event of NOTIFICATION_EVENTS.filter((e) => !(ALL_CHATS_NOTIFICATION_EVENTS as readonly string[]).includes(e)))
      expect(defaultPreference(event)).toEqual({ in_app: true, email: false,
        push: event === 'number_quality' || event === 'flow_failed' || event === 'handoff_unassigned' });
    expect(defaultPreference('handoff_unassigned')).toEqual({ in_app: true, email: false, push: true });
    for (const [event, push] of [['flow_failed', true], ['number_quality', true], ['handoff_unassigned', true], ['mention', false]] as const) {
      const { tx, queries } = fakeTx([]);
      await createNotification(tx, { ...base, event, userIds: [bob] });
      // COALESCE(p.push, <default>): the default is the third bound value, after in_app and email.
      expect(queries[0].slice(0, 3)).toEqual([true, false, push]);
    }
  });

  it('gives nothing by default for the opt-in "all chats" events (v1.1-l)', async () => {
    for (const event of ALL_CHATS_NOTIFICATION_EVENTS) {
      expect(defaultPreference(event)).toEqual({ in_app: false, email: false, push: false });
      expect(NOTIFICATION_TYPE_BY_EVENT[event]).toBe(event);
      const { tx, queries } = fakeTx([]);
      await createNotification(tx, { ...base, event, userIds: [bob] });
      expect(queries[0].slice(0, 3)).toEqual([false, false, false]);
    }
  });

  it('maps flow_failed onto its own notification type', () => {
    expect(NOTIFICATION_TYPE_BY_EVENT.flow_failed).toBe('flow_failed');
  });

  it('maps ai_key_failing (v1.3-c) onto its own notification type, with push off by default', () => {
    expect(NOTIFICATION_EVENTS).toContain('ai_key_failing');
    expect(NOTIFICATION_TYPE_BY_EVENT.ai_key_failing).toBe('ai_key_failing');
    expect(defaultPreference('ai_key_failing')).toEqual({ in_app: true, email: false, push: false });
  });

  it('maps automation_summary (v1.3-d) onto its own notification type, with push off by default', () => {
    expect(NOTIFICATION_EVENTS).toContain('automation_summary');
    expect(NOTIFICATION_TYPE_BY_EVENT.automation_summary).toBe('automation_summary');
    expect(defaultPreference('automation_summary')).toEqual({ in_app: true, email: false, push: false });
  });

  it('maps handoff_unassigned onto its own notification type', () => {
    expect(NOTIFICATION_EVENTS).toContain('handoff_unassigned');
    expect(NOTIFICATION_TYPE_BY_EVENT.handoff_unassigned).toBe('handoff_unassigned');
  });

  it('does nothing without recipients', async () => {
    const { tx, queries } = fakeTx([]);
    expect(await createNotification(tx, { ...base, userIds: [] })).toEqual({ inApp: [], emailQueued: [] });
    expect(queries).toHaveLength(0);
  });

  it('maps number quality onto the existing health alert type', () => {
    expect(NOTIFICATION_TYPE_BY_EVENT.number_quality).toBe('whatsapp_number_health');
  });

  it.each([
    [{ link: 'https://evil.example' }, 'Invalid notification link'],
    [{ link: '//evil.example' }, 'Invalid notification link'],
    [{ title: '   ' }, 'Notification title is required'],
    [{ event: 'nope' }, 'Invalid notification event'],
    [{ accountId: 'x' }, 'Invalid notification account'],
    [{ conversationId: 'x' }, 'Invalid notification conversation'],
    [{ dedupeKey: 'k'.repeat(201) }, 'Invalid notification dedupe key'],
  ])('rejects %j', async (patch, message) => {
    const { tx } = fakeTx([]);
    await expect(createNotification(tx, { ...base, userIds: [bob], ...(patch as object) } as never)).rejects.toThrow(message);
  });
});

describe('instant email for urgent alerts (v1.3-a)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const urgent = { ...base, event: 'flow_failed' as const, title: 'Flow "Welcome" failed' };
  /** fakeTx plus the workspace's stored list (undefined = never saved). */
  function settingsTx(prefs: Pref[], list?: string[], options = {}) {
    const fake = fakeTx(prefs, options);
    let settingsReads = 0;
    const recipients = fake.tx.$queryRaw as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>;
    const tx = { ...fake.tx, $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join('?').includes('workspace_alert_settings')) return recipients(strings, ...values);
      settingsReads++;
      return list ? [{ instant_events: list }] : [];
    } } as unknown as TenantTransaction;
    const emails = () => fake.writes.filter((w) => w.sql.includes('notification_email_queue'));
    const jobs = () => fake.writes.filter((w) => w.sql.includes('INSERT INTO jobs'));
    return { tx, emails, jobs, reads: () => settingsReads };
  }
  // The INSERT's last two values are `instant` and `forced`.
  const instant = (write: { values: unknown[] }) => write.values.at(-2);
  const forced = (write: { values: unknown[] }) => write.values.at(-1);

  it.each(['', 'TRUE'])('changes nothing with the switch %j, forceEmail included', async (value) => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', value);
    const t = settingsTx([{ user_id: bob, in_app: true, email: true }, { user_id: carol, in_app: true, email: false }]);
    expect(await createNotification(t.tx, { ...urgent, userIds: [bob, carol], forceEmail: true })).toEqual({ inApp: [bob, carol], emailQueued: [bob] });
    expect(t.emails().map(instant)).toEqual([false]);
    expect(t.reads()).toBe(0);
    expect(t.jobs()).toHaveLength(0);
  });

  it('marks the entries of a listed urgent event and queues one job for the call', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    const t = settingsTx([{ user_id: bob, in_app: true, email: true }, { user_id: carol, in_app: false, email: true }]);
    await createNotification(t.tx, { ...urgent, userIds: [bob, carol] });
    expect(t.emails().map(instant)).toEqual([true, true]);
    expect(t.emails().map(forced)).toEqual([false, false]);
    expect(t.jobs()).toHaveLength(1);
    expect(t.jobs()[0].values).toEqual(['inbox.notification_instant_email', account]);
  });

  it('leaves other events, unlisted events and members without email to the digest', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    const other = settingsTx([{ user_id: bob, in_app: true, email: true }]);
    await createNotification(other.tx, { ...base, userIds: [bob] });
    const unlisted = settingsTx([{ user_id: bob, in_app: true, email: true }], ['usage_limit']);
    await createNotification(unlisted.tx, { ...urgent, userIds: [bob], forceEmail: true });
    for (const t of [other, unlisted]) {
      expect(t.emails().map(instant)).toEqual([false]);
      expect(t.emails().map(forced)).toEqual([false]);
      expect(t.jobs()).toHaveLength(0);
    }
    expect(other.reads()).toBe(0);
    const silent = settingsTx([{ user_id: bob, in_app: true, email: false }]);
    await createNotification(silent.tx, { ...urgent, userIds: [bob] });
    expect(silent.emails()).toHaveLength(0);
    expect(silent.reads()).toBe(0);
    expect(silent.jobs()).toHaveLength(0);
  });

  it('forceEmail reaches a member whose email is off, only when the event is instant', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    const on = settingsTx([{ user_id: bob, in_app: true, email: false }]);
    expect((await createNotification(on.tx, { ...urgent, userIds: [bob], forceEmail: true })).emailQueued).toEqual([bob]);
    expect(on.jobs()).toHaveLength(1);
    const off = settingsTx([{ user_id: bob, in_app: true, email: false }], []);
    expect((await createNotification(off.tx, { ...urgent, userIds: [bob], forceEmail: true })).emailQueued).toEqual([]);
    expect(off.jobs()).toHaveLength(0);
  });

  it('queues nothing for an alert that was already raised', async () => {
    vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
    const t = settingsTx([{ user_id: bob, in_app: true, email: true }], undefined, { duplicate: true });
    await createNotification(t.tx, { ...urgent, userIds: [bob], dedupeKey: 'flow:1' });
    expect(t.emails()).toHaveLength(0);
    expect(t.jobs()).toHaveLength(0);
  });
});

describe('isNotificationLink', () => {
  it('allows only relative in-app paths', () => {
    expect(isNotificationLink('/inbox')).toBe(true);
    expect(isNotificationLink('/\\evil')).toBe(false);
    expect(isNotificationLink('//evil')).toBe(false);
    expect(isNotificationLink('inbox')).toBe(false);
    expect(isNotificationLink('/' + 'a'.repeat(500))).toBe(false);
  });
});
