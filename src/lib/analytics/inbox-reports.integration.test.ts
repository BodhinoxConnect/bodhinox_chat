/// <reference types="vite/client" />
// The inbox reports (backlog 318) on PostgreSQL as the app role: every part adds up to a figure of the present reports, what
// counts as answered, which hours decide, and whose chats and numbers a member gets.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { scheduleFor } from '@/lib/inbox/hours';
import { isWithinWorkingHours } from '@/lib/inbox/working-hours';
import {
  cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { computeDailyRows } from './daily';
import { FREE_REASONS, inboxReport, MESSAGE_KINDS, unansweredChats, type InboxReport } from './inbox-reports';
import { groupedMetrics, trendReport, type InsightFilters } from './insights';
import { parseRange } from './range';

vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const ZONE = 'Asia/Kathmandu'; // UTC+5:45
const NOW = new Date('2026-12-20T12:00:00Z');
const NOVEMBER = { preset: 'custom', from: '2026-11-01', to: '2026-11-30' };
const november = (zone = ZONE) => parseRange(NOVEMBER, zone, NOW);
const sum = (record: Record<string, number>) => Object.values(record).reduce((a, b) => a + b, 0);

describe.skipIf(!fixtureDatabaseUrls())('inbox reports on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let A = '', main = '', second = '', instagram = '';
  let agent: FixtureUser, viewer: FixtureUser, admin: FixtureUser;
  const as = <T>(user: { context: TenantContext }, run: (tx: TenantTransaction) => Promise<T>) => withTenant(user.context, run);
  const report = (filters: InsightFilters = {}, user = admin, range = november()) => as(user, (tx) => inboxReport(tx, user.context.accountId, range, filters));
  const list = (user = admin, filters: InsightFilters = {}, range = november()) =>
    as(user, (tx) => unansweredChats(tx, { accountId: user.context.accountId, userId: user.userId, role: user.role }, range, filters));

  /** Rows as they are stored, without the triggers that would date or reopen the chats again. */
  const raw = async (sql: string, values: unknown[]) => {
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      const { rows } = await client.query(sql, values);
      await client.query('COMMIT');
      return rows;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const chat = async (over: { account?: string; number?: string | null; channel?: string; assignee?: string | null; resolved?: string | null; name?: string; reopened?: string; times?: number; spam?: boolean } = {}) => {
    const account = over.account ?? A, owner = account === A ? pair.a.users.owner.userId : pair.b.users.owner.userId, id = randomUUID();
    const [contact] = await raw(`INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id`,
      [account, owner, over.name ?? 'Reports customer', `9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
    const channel = over.channel ?? 'whatsapp';
    await raw(`INSERT INTO conversations(id,account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,web_widget_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status,reopened_at,reopened_count,spam_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'2026-10-01T00:00:00Z',$10,$11,$12,$13,$14,$15)`, [id, account, owner, contact.id, channel,
      channel === 'whatsapp' ? (over.number === undefined ? main : over.number) : null, channel === 'instagram' ? instagram : null, channel === 'webchat' ? instagram : null, over.assignee ?? null,
      over.resolved ?? null, over.resolved ? 'resolved' : 'bot', over.resolved ? 'closed' : 'open',
      over.reopened ?? null, over.times ?? (over.reopened ? 1 : 0), over.spam ? '2026-11-10T10:00:00Z' : null]);
    return id;
  };
  const say = async (conversation: string, sender: 'customer' | 'agent' | 'bot', at: string, over: Record<string, unknown> = {}, account = A) => {
    const row: Record<string, unknown> = {
      account_id: account, conversation_id: conversation, sender_type: sender, content_type: 'text', content_text: 'x', status: 'delivered',
      message_id: `wamid.${randomUUID()}`, created_at: at, ...over,
    };
    const keys = Object.keys(row);
    await raw(`INSERT INTO messages(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    return row.message_id as string;
  };
  const settings = (zone: string, week: unknown, visibility = 'all') => q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,agent_visibility)
    VALUES($1,$2,$3,$4) ON CONFLICT (account_id) DO UPDATE SET timezone=$2,working_hours=$3,agent_visibility=$4`, [A, zone, JSON.stringify(week), visibility]);
  const week = (start: string, end: string) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start, end }]]));
  const clear = () => raw('DELETE FROM messages WHERE account_id=$1', [A]).then(() => raw('DELETE FROM conversations WHERE account_id=$1 AND id<>$2', [A, pair.a.conversationId]));
  /** Limits a member to these numbers (none: no channel at all). */
  const limitTo = async (user: FixtureUser, numbers: string[] | null) => {
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, user.userId]);
    if (!numbers) return;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, user.userId]);
    for (const number of numbers) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, user.userId, number]);
  };

  /** Every "Fits" of the design, against the present reports' own functions. */
  const fits = async (r: InboxReport, filters: InsightFilters = {}, range = november()) => {
    const [trend, byChannel, daily] = await as(admin, async (tx) => [
      await trendReport(tx, A, range, filters), await groupedMetrics(tx, A, range, 'channel', filters),
      await computeDailyRows(tx, A, range.timezone, range.startDay, range.endDay)] as const);
    if (!filters.channel && !filters.whatsappConfigId)
      expect(r.received.total).toBe(daily.reduce((n, d) => n + (d.messagesIn), 0));
    expect(r.received.open + r.received.closed + r.received.noHours).toBe(r.received.total);
    expect(r.sent.total).toBe(trend.totals.msgs);
    expect(sum(r.sent.kinds)).toBe(r.sent.total);
    expect(r.whatsapp.total).toBe(byChannel.find((c) => c.key === 'whatsapp')?.msgs ?? 0);
    expect(r.whatsapp.inWindow + r.whatsapp.outside).toBe(r.whatsapp.total);
    expect(r.whatsapp.charged + r.whatsapp.free + r.whatsapp.notReported).toBe(r.whatsapp.total);
    expect(sum(r.whatsapp.reasons)).toBe(r.whatsapp.free);
    expect(r.resolved).toBe(trend.totals.resolved);
    expect(r.unanswered).toBeLessThanOrEqual(r.resolved);
    const total = (key: 'received' | 'closed' | 'sent' | 'resolved' | 'unanswered') => r.numbers.reduce((n, line) => n + line[key], 0);
    expect([total('received'), total('closed'), total('sent'), total('resolved'), total('unanswered')])
      .toEqual([r.received.total, r.received.closed, r.sent.total, r.resolved, r.unanswered]);
  };

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'b318' });
    A = pair.a.accountId;
    main = pair.a.whatsappConfigId;
    ({ agent, viewer, admin } = pair.a.users);
    const owner = pair.a.users.owner.userId;
    second = (await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
      VALUES($1,$2,$3,$4,'x','connected','Second number') RETURNING id::text AS id`, [A, owner, `b318-${randomUUID()}`, `b318-waba-${randomUUID()}`]))[0].id;
    instagram = randomUUID();
    await raw('DELETE FROM messages WHERE account_id=ANY($1)', [[A, pair.b.accountId]]);
    await settings(ZONE, week('09:00', '17:00'));
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) {
      await raw('DELETE FROM messages WHERE account_id=$1', [A]);
      await cleanupTenants([A, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('gives zeros without data, and refuses more than 90 days', async () => {
    const r = await report();
    expect([r.received.total, r.sent.total, r.whatsapp.total, r.resolved, r.unanswered, r.numbers]).toEqual([0, 0, 0, 0, 0, []]);
    await fits(r);
    expect(await list()).toEqual({ visible: 0, rows: [] });
    const days = (from: string) => parseRange({ preset: 'custom', from, to: '2026-11-30' }, ZONE, NOW);
    await expect(report({}, admin, days('2026-09-02'))).resolves.toBeTruthy(); // 90 days
    for (const run of [report({}, admin, days('2026-09-01')), list(admin, {}, days('2026-09-01'))])
      await expect(run).rejects.toMatchObject({ code: 'range_too_long' });
  });

  it('tells kinds, window and price apart, and every part adds up, whole and filtered', async () => {
    await clear();
    const one = await chat(), two = await chat({ number: second }), none = await chat({ number: null });
    const insta = await chat({ channel: 'instagram' }), web = await chat({ channel: 'webchat' });
    // The window: a day after the customer's last message, to the second, also when they wrote before the period.
    await say(one, 'customer', '2026-10-31T18:00:00Z'); // 23:45 on 31 October: not in the period
    await say(one, 'agent', '2026-11-01T17:59:59Z', { sender_id: agent.userId, pricing_category: 'service', pricing_type: 'free_customer_service', pricing_subtype: 'free_tier', pricing_billable: false });
    await say(one, 'agent', '2026-11-01T18:00:00Z', { sender_id: agent.userId, pricing_category: 'service', pricing_type: 'regular', pricing_billable: true });
    // Kinds.
    await say(one, 'bot', '2026-11-02T06:00:00Z', { content_type: 'template', interactive_payload: { broadcast_id: randomUUID() }, pricing_category: 'marketing', pricing_type: 'regular', pricing_billable: true });
    await say(one, 'bot', '2026-11-02T06:01:00Z', { ai_generated: true, pricing_category: 'service', pricing_type: 'free_customer_service', pricing_billable: false });
    await say(one, 'bot', '2026-11-02T06:02:00Z', { pricing_category: 'service', pricing_type: 'free_entry_point', pricing_billable: false });
    await say(one, 'agent', '2026-11-02T06:03:00Z', { interactive_payload: { sent_via: 'api' }, pricing_category: 'service', pricing_type: 'free_customer_service', pricing_subtype: 'paid_exempt', pricing_billable: false });
    await say(one, 'agent', '2026-11-02T06:04:00Z', { coexistence_origin: 'echo', pricing_category: 'service', pricing_type: 'something_new', pricing_billable: false });
    await say(one, 'agent', '2026-11-02T06:05:00Z'); // no sender: a payment or appointment notice
    const step = await say(one, 'bot', '2026-11-02T06:06:00Z', { pricing_category: 'utility' });
    await raw(`INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,channel_message_id,created_at,updated_at)
      VALUES($1,$2,now(),$2,$2,$2,'sent',$3,'2026-11-02T06:05:59Z','2026-11-02T06:06:01Z')`, [A, randomUUID(), step]);
    // Never counted: a failed one, and another workspace's message with the same id.
    await say(one, 'bot', '2026-11-02T06:07:00Z', { status: 'failed' });
    await say(await chat({ account: pair.b.accountId, number: pair.b.whatsappConfigId }), 'bot', '2026-11-02T06:06:00Z', { message_id: step }, pair.b.accountId);
    await say(two, 'customer', '2026-11-03T06:00:00Z');
    await say(two, 'agent', '2026-11-03T06:00:00Z', { sender_id: agent.userId }); // the same second, stored after it
    await say(none, 'customer', '2026-11-03T06:00:00Z');
    for (const id of [insta, web]) {
      await say(id, 'customer', '2026-11-04T06:00:00Z');
      await say(id, 'agent', '2026-11-04T06:01:00Z', { sender_id: agent.userId });
    }
    // The first and the last second of November in Kathmandu, and one second to either side.
    for (const at of ['2026-10-31T18:14:59Z', '2026-10-31T18:15:00Z', '2026-11-30T18:14:59Z', '2026-11-30T18:15:00Z']) await say(two, 'customer', at);

    const r = await report();
    await fits(r);
    expect(r.received.total).toBe(6);
    expect(r.sent.kinds).toEqual({ campaign: 1, ai: 1, automation: 1, api: 1, team: 5, phone_app: 1, system: 1, sequence: 1 });
    expect(r.whatsapp).toEqual({ total: 10, inWindow: 2, outside: 8, charged: 2, free: 5, notReported: 3,
      reasons: { freeTier: 1, exempt: 1, entryPoint: 1, service: 1, other: 1 } });
    expect(Object.fromEntries(r.numbers.map((l) => [l.key, [l.received, l.sent]]))).toEqual({ [main]: [0, 9], [second]: [3, 1], none: [1, 0], other: [2, 2] });
    for (const filters of [{ channel: 'whatsapp' }, { channel: 'instagram' }, { whatsappConfigId: second }, { channel: 'whatsapp', whatsappConfigId: main }] as InsightFilters[])
      await fits(await report(filters), filters);
    expect((await report({ channel: 'instagram' })).whatsapp.total).toBe(0);
    expect(Object.keys(r.sent.kinds).sort()).toEqual([...MESSAGE_KINDS].sort());
    expect(Object.keys(r.whatsapp.reasons).sort()).toEqual([...FREE_REASONS].sort());
  });

  it('counts a chat as answered only for a reply of a person or the AI before it was closed', async () => {
    await clear();
    const closed = '2026-11-10T10:00:00Z', asked = '2026-11-10T09:00:00Z', later = '2026-11-10T09:30:00Z';
    const make = async (rows: ['customer' | 'agent' | 'bot', string, Record<string, unknown>][], over: Parameters<typeof chat>[0] = {}) => {
      const id = await chat({ resolved: closed, ...over });
      for (const row of rows) await say(id, ...row);
      return id;
    };
    const open = [
      await make([['customer', asked, {}]]),
      await make([['customer', asked, {}], ['bot', later, {}]]), // only a flow
      await make([['customer', asked, {}], ['agent', later, { content_type: 'template', sender_id: agent.userId }]]),
      await make([['customer', asked, {}], ['agent', later, { status: 'failed', sender_id: agent.userId }]]),
      await make([['customer', asked, {}], ['agent', '2026-11-10T10:00:01Z', { sender_id: agent.userId }]]), // after the closing
      await make([['customer', '2026-08-01T00:00:00Z', {}]]), // long before the period
      await make([['customer', asked, {}]], { channel: 'instagram' }),
    ];
    await make([['customer', asked, {}], ['agent', later, { sender_id: agent.userId }]]);
    await make([['customer', asked, {}], ['bot', later, { ai_generated: true }]]);
    await make([['customer', asked, {}], ['agent', asked, { sender_id: agent.userId }]]); // the same second, stored after it
    await make([['agent', later, { sender_id: agent.userId }]]); // the customer never wrote
    await make([['customer', '2026-11-10T08:00:00Z', {}], ['agent', '2026-11-10T08:30:00Z', { sender_id: agent.userId }], ['customer', asked, { content_text: 'Thanks!' }]]);
    await make([['agent', '2026-11-10T08:30:00Z', { sender_id: agent.userId }], ['customer', asked, { content_text: 'Thanks!' }]]); // the team wrote first
    await make([['customer', asked, {}]], { resolved: null }); // open again: out of both
    await make([['customer', asked, {}]], { resolved: '2026-11-30T18:15:00Z' }); // 1 December in Kathmandu
    const r = await report();
    await fits(r);
    expect([r.resolved, r.unanswered]).toEqual([13, open.length]);
    const rows = (await list()).rows;
    expect(rows.map((row) => row.id).sort()).toEqual([...open].sort());
    expect(await as(admin, (tx) => unansweredChats(tx, { accountId: A, userId: admin.userId, role: 'admin' }, november(), {}, 4))).toMatchObject({ visible: 7, rows: { length: 4 } });
  });

  it('looks at a chat since its last opening, and says less when that is not known', async () => {
    await clear();
    const by = { sender_id: '' }, resolved = '2026-11-12T10:00:00Z', reopened = '2026-11-11T09:00:00Z', before = '2026-11-10T10:00:00Z';
    by.sender_id = agent.userId;
    type Row = ['customer' | 'agent' | 'bot', string, Record<string, unknown>?];
    const make = async (rows: Row[], over: Parameters<typeof chat>[0] = { reopened }, closed = before) => {
      const id = await chat({ resolved, ...over });
      if (over.reopened) await raw(`INSERT INTO conversation_handling_events(account_id,conversation_id,kind,created_at) VALUES($1,$2,'resolved',$3),($1,$2,'reopened',$4),($1,$2,'resolved',$5)`,
        [A, id, closed, over.reopened, resolved]);
      for (const row of rows) await say(id, ...row);
      return id;
    };
    const answered: Row[] = [['customer', '2026-11-10T08:00:00Z'], ['agent', '2026-11-10T09:00:00Z', by]];
    const listed = [
      await make([...answered, ['customer', '2026-11-11T08:59:58Z']]), // the question that opened it again, stored just before
      await make([...answered, ['customer', '2026-11-11T08:59:58Z'], ['bot', '2026-11-11T09:01:00Z'], ['customer', '2026-11-11T12:00:00Z']]),
      await make([['customer', '2026-11-11T08:55:00Z'], ['agent', '2026-11-11T08:57:00Z', by], ['customer', '2026-11-11T08:59:58Z']], { reopened }, '2026-11-11T08:58:00Z'), // answered and closed two minutes before
      await make([...answered, ['customer', '2026-11-11T08:40:00Z']]), // written twenty minutes before it reached us and opened the chat
      await make([...answered, ['agent', '2026-11-10T12:00:00Z', by], ['customer', '2026-11-11T08:59:58Z']]), // a follow-up after the closing is no answer
      await make([['customer', '2026-10-20T08:00:00Z']], { times: 2 }), // reopened before its time was kept, never answered
    ];
    await make([...answered, ['customer', '2026-11-11T08:59:58Z'], ['agent', '2026-11-11T09:30:00Z', by]]);
    await make([...answered, ['customer', '2026-11-11T08:59:58Z'], ['agent', '2026-11-11T09:30:00Z', by], ['customer', '2026-11-12T09:00:00Z', { content_text: 'Thanks!' }]]);
    await make([...answered, ['customer', '2026-11-10T12:00:00Z'], ['agent', '2026-11-10T12:10:00Z', by]]); // answered while closed, opened again by a person
    await make(answered); // opened again by a person, nothing written since
    await make([...answered, ['customer', '2026-11-11T08:57:00Z', { content_text: 'Thanks!' }]], { reopened }, '2026-11-11T08:58:00Z');
    await make([...answered, ['customer', '2026-11-11T08:59:58Z']], { times: 1 }); // the opening is not known, somebody replied once
    const r = await report();
    await fits(r);
    expect([r.resolved, r.unanswered]).toEqual([12, listed.length]);
    expect((await list()).rows.map((row) => row.id).sort()).toEqual([...listed].sort());
  });

  it("works with the times the database's own triggers write", async () => {
    await clear();
    // A minute past now: a closing in the same millisecond as the end of the range would fall outside it. An hour back: midnight.
    const today = () => ({ ...parseRange({ preset: 'today' }, 'UTC', new Date()), from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000) }), id = await chat();
    const set = (state: string) => q("UPDATE conversations SET status=$2 WHERE id=$1", [id, state]);
    const write = (sender: 'customer' | 'agent') => say(id, sender, new Date().toISOString(), sender === 'agent' ? { sender_id: agent.userId } : {});
    const count = async () => [(await report({}, admin, today())).unanswered, (await list(admin, {}, today())).rows.length];
    await write('customer');
    await write('agent');
    await write('customer');
    await set('closed');
    expect(await count()).toEqual([0, 0]); // asks, answered, "Thanks!", closed
    await set('open');
    await set('closed');
    expect(await count()).toEqual([0, 0]); // opened by hand, nothing new
    await write('customer');
    await set('open');
    await set('closed');
    expect(await count()).toEqual([1, 1]); // a new question, closed without a reply
    await set('open');
    await write('agent');
    await set('closed');
    expect(await count()).toEqual([0, 0]);
  });

  it('leaves chats in Spam out of the total and the list while spam protection is on', async () => {
    await clear();
    const resolved = '2026-11-10T10:00:00Z', seen = await chat({ resolved }), spam = await chat({ resolved, spam: true });
    for (const id of [seen, spam]) await say(id, 'customer', '2026-11-10T09:00:00Z');
    expect(await report()).toMatchObject({ unanswered: 2, spamLeftOut: false });
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    try {
      const r = await report();
      expect(r).toMatchObject({ unanswered: 1, spamLeftOut: true });
      expect(r.numbers.reduce((n, line) => n + line.unanswered, 0)).toBe(1);
      expect(await list()).toMatchObject({ visible: 1, rows: [{ id: seen }] });
    } finally {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
    }
  });

  it("goes by Meta's type where the charged mark is missing", async () => {
    await clear();
    const id = await chat();
    for (const [type, billable] of [['regular', null], ['free_customer_service', null], ['free_entry_point', null], ['something_new', null], [null, null], ['regular', false], ['free_customer_service', true]])
      await say(id, 'bot', '2026-11-02T06:00:00Z', { pricing_category: 'service', pricing_type: type, pricing_billable: billable });
    const r = await report();
    await fits(r);
    expect(r.whatsapp).toMatchObject({ charged: 2, free: 3, notReported: 2, reasons: { freeTier: 0, exempt: 0, entryPoint: 1, service: 1, other: 1 } });
  });

  it('names who had the chat, also after the closing gave it back', async () => {
    await clear();
    const kept = await chat({ resolved: '2026-11-10T10:00:00Z', assignee: agent.userId, name: '+91 98765 43210' });
    const back = await chat({ resolved: '2026-11-10T11:00:00Z' });
    for (const id of [kept, back]) await say(id, 'customer', '2026-11-10T09:00:00Z');
    for (const [kind, source, target] of [['resolved', null, agent.userId], ['unassigned', agent.userId, null]])
      await raw(`INSERT INTO conversation_handling_events(account_id,conversation_id,kind,from_user_id,to_user_id,created_at) VALUES($1,$2,$3,$4,$5,'2026-11-10T11:00:00Z')`, [A, back, kind, source, target]);
    const rows = (await list()).rows;
    expect(rows.map((row) => [row.id, row.person])).toEqual([[back, 'b318 a agent'], [kept, 'b318 a agent']]);
    expect(rows[1].name).toBe('+91 98765 43210');
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, viewer.userId]);
    const masked = (await list(viewer)).rows;
    expect(masked[1].name).not.toContain('98765');
    expect(masked.every((row) => row.phone?.includes('•'))).toBe(true);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [A, viewer.userId]);
  });

  describe('after hours', () => {
    const times = async (id: string, list: string[]) => { for (const at of list) await say(id, 'customer', at); };
    /** Chat by chat and to the second, by the code that sends the away reply. */
    const oneByOne = async (range = november()) => {
      const rows = await q<{ conversation_id: string; created_at: Date }>(`SELECT conversation_id::text, created_at FROM messages
        WHERE account_id=$1 AND sender_type='customer' AND created_at >= $2 AND created_at < $3`, [A, range.from, range.to]);
      return as(admin, async (tx) => {
        let closed = 0;
        for (const row of rows) if (!isWithinWorkingHours(await scheduleFor(tx, A, { kind: 'conversation', conversationId: row.conversation_id }), row.created_at)) closed += 1;
        return closed;
      });
    };

    it('knows zones with 45 minutes, times off the quarter hour and hours past midnight', async () => {
      await clear();
      const id = await chat();
      await settings(ZONE, week('09:00', '17:00'));
      await times(id, ['2026-11-10T03:14:59Z', '2026-11-10T03:15:00Z', '2026-11-10T11:14:59Z', '2026-11-10T11:15:00Z']); // 08:59:59, 09:00, 16:59:59, 17:00
      expect((await report()).received).toEqual({ total: 4, open: 2, closed: 2, noHours: 0 });
      await settings(ZONE, week('09:07', '16:58'));
      await times(id, ['2026-11-10T03:21:59Z', '2026-11-10T03:22:00Z', '2026-11-10T11:12:59Z', '2026-11-10T11:13:00Z']);
      expect((await report()).received).toEqual({ total: 8, open: 2, closed: 6, noHours: 0 });
      expect(await oneByOne()).toBe(6);
      // Friday 22:00 to Saturday 02:00, as the settings store it.
      await settings(ZONE, { fri: [{ start: '22:00', end: '24:00' }], sat: [{ start: '00:00', end: '02:00' }] });
      await times(id, ['2026-11-13T16:14:59Z', '2026-11-13T16:15:00Z', '2026-11-13T18:15:00Z', '2026-11-13T20:14:59Z', '2026-11-13T20:15:00Z']);
      expect((await report()).received).toEqual({ total: 13, open: 3, closed: 10, noHours: 0 });
      expect(await oneByOne()).toBe(10);
      await fits(await report());
      await settings(ZONE, {});
      expect((await report()).received).toEqual({ total: 13, open: 0, closed: 0, noHours: 13 });
    });

    it('follows both clock changes, also one of half an hour', async () => {
      const changes = [
        ['Europe/Berlin', '2026-10-25', ['07:59:59', '08:00:00', '15:59:59', '16:00:00'], '2026-10-24', '2026-10-26'],
        ['Europe/Berlin', '2026-03-29', ['06:59:59', '07:00:00', '14:59:59', '15:00:00'], '2026-03-28', '2026-03-30'],
      ] as const;
      for (const [zone, day, at, from, to] of changes) {
        await clear();
        await settings(zone, week('09:00', '17:00'));
        await times(await chat(), at.map((time) => `${day}T${time}Z`));
        const range = parseRange({ preset: 'custom', from, to }, zone, NOW);
        expect((await report({}, admin, range)).received).toEqual({ total: 4, open: 2, closed: 2, noHours: 0 });
        expect(await oneByOne(range)).toBe(2);
      }
      // Lord Howe goes back 30 minutes on 5 April 2026 at 02:00, so 01:30 to 02:00 comes twice.
      await clear();
      await settings('Australia/Lord_Howe', week('01:30', '02:00'));
      await times(await chat(), Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 3, 4, 14, i * 10)).toISOString()));
      const range = parseRange({ preset: 'custom', from: '2026-04-04', to: '2026-04-06' }, 'Australia/Lord_Howe', NOW);
      expect((await report({}, admin, range)).received).toEqual({ total: 12, open: 6, closed: 6, noHours: 0 });
      expect(await oneByOne(range)).toBe(6);
    });

    it("uses the number's week, then that of the assignee's first team, then the workspace's, and holidays", async () => {
      await clear();
      await settings(ZONE, week('09:00', '17:00'));
      vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
      try {
        const teams = [randomUUID(), randomUUID(), randomUUID()];
        for (const [i, id] of teams.entries()) {
          await q('INSERT INTO teams(id,account_id,name,created_at) VALUES($1,$2,$3,$4)', [id, A, `Team ${i} ${id}`, `2026-01-0${i + 1}T00:00:00Z`]);
          await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [A, id, agent.userId]);
        }
        const override = (scope: string, id: string, value: unknown) => q('INSERT INTO working_hours_overrides(account_id,scope_type,scope_id,week) VALUES($1,$2,$3,$4)', [A, scope, id, JSON.stringify(value)]);
        await override('team', teams[0], {}); // without a time: ignored
        await override('team', teams[1], week('20:00', '21:00'));
        await override('team', teams[2], week('22:00', '23:00'));
        await override('number', second, week('00:00', '01:00'));
        const at = Array.from({ length: 24 }, (_, h) => new Date(Date.UTC(2026, 10, 10, h, 20)).toISOString());
        const chats = [await chat(), await chat({ assignee: agent.userId }), await chat({ number: second, assignee: agent.userId }),
          await chat({ channel: 'instagram', assignee: agent.userId }), await chat({ number: null, assignee: viewer.userId })];
        for (const id of chats) await times(id, at);
        const r = await report();
        await fits(r);
        expect(r.received).toEqual({ total: 120, open: 8 + 1 + 1 + 1 + 8, closed: 101, noHours: 0 });
        expect(await oneByOne()).toBe(101);
        expect(Object.fromEntries(r.numbers.map((l) => [l.key, l.closed]))).toEqual({ [main]: 39, [second]: 23, other: 23, none: 16 });
        await q("INSERT INTO workspace_holidays(account_id,holiday_date,yearly,name) VALUES($1,'2020-11-10',true,'Day off')", [A]);
        expect((await report()).received.closed).toBe(await oneByOne());
        // Without a week only the holiday is closed.
        await settings(ZONE, {});
        await q('DELETE FROM working_hours_overrides WHERE account_id=$1', [A]);
        const quiet = await report();
        expect(quiet.received.open).toBe(0);
        expect(quiet.received.closed).toBe(await oneByOne());
        expect(quiet.received.noHours).toBe(120 - quiet.received.closed);
        vi.stubEnv('WORKING_HOURS_V2_ENABLED', '');
        expect((await report()).received.noHours).toBe(120);
      } finally {
        vi.stubEnv('WORKING_HOURS_V2_ENABLED', '');
        for (const table of ['working_hours_overrides', 'workspace_holidays', 'team_members', 'teams']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [A]);
        await settings(ZONE, week('09:00', '17:00'));
      }
    });
  });

  describe('who sees what', () => {
    let mine = '', others = '', free = '', elsewhere = '';
    beforeAll(async () => {
      await clear();
      const resolved = '2026-11-10T10:00:00Z';
      mine = await chat({ resolved, assignee: agent.userId });
      others = await chat({ resolved, assignee: admin.userId });
      free = await chat({ resolved, number: second });
      elsewhere = await chat({ resolved, account: pair.b.accountId, number: pair.b.whatsappConfigId });
      for (const id of [mine, others, free]) await say(id, 'customer', '2026-11-10T09:00:00Z');
      await say(elsewhere, 'customer', '2026-11-10T09:00:00Z', {}, pair.b.accountId);
    });
    const ids = async (user: FixtureUser) => (await list(user)).rows.map((row) => row.id).sort();
    const team = async (members: string[]) => {
      const id = randomUUID();
      await q('INSERT INTO teams(id,account_id,name) VALUES($1,$2,$3)', [id, A, `T ${id}`]);
      for (const user of members) await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [A, id, user]);
    };

    it('lists only chats the member may open in the inbox; the count stays that of the workspace', async () => {
      for (const user of [admin, agent, viewer]) expect(await ids(user)).toEqual([mine, others, free].sort());
      await settings(ZONE, {}, 'assigned_or_team');
      expect(await ids(admin)).toHaveLength(3);
      expect(await ids(agent)).toEqual([mine, free].sort());
      expect((await list(agent)).visible).toBe(2);
      expect((await report({}, agent)).unanswered).toBe(3);
      // A lead has no wider rule of their own in this code: the chats of a team's members are open to the whole team.
      await team([agent.userId, admin.userId]);
      expect(await ids(agent)).toHaveLength(3);
      expect(await ids(viewer)).toEqual([free]);
      await q('DELETE FROM teams WHERE account_id=$1', [A]);
      await settings(ZONE, {}, 'all');
    });

    it('shows only the numbers the member may use, the others as one line that keeps the sum', async () => {
      await limitTo(agent, [second]);
      const r = await report({}, agent);
      await fits(r);
      expect(r.numbers.map((l) => [l.key, l.label, l.received])).toEqual([['hidden', null, 2], [second, 'Second number', 1]]);
      expect(JSON.stringify(r)).not.toContain(main);
      expect(await ids(agent)).toEqual([free]);
      await expect(report({ whatsappConfigId: main }, agent)).rejects.toMatchObject({ status: 403 });
      expect((await report({ whatsappConfigId: second }, agent)).received.total).toBe(1);
      await limitTo(agent, null);
    });

    it('keeps another workspace out', async () => {
      const b = pair.b.users.admin;
      expect((await report({}, b)).received.total).toBe(1);
      expect((await list(b)).rows.map((row) => row.id)).toEqual([elsewhere]);
      await expect(report({ whatsappConfigId: main }, b)).rejects.toMatchObject({ status: 403 });
      expect((await list(b, { whatsappConfigId: main })).rows).toEqual([]);
      // The id of the other workspace with this member's session gives nothing either.
      const foreign = await as(b, (tx) => unansweredChats(tx, { accountId: A, userId: b.userId, role: 'admin' }, november()));
      expect(foreign.rows).toEqual([]);
    });

    it('needs Reports, and Chats for the list, also with a custom role', async () => {
      vi.stubEnv('INBOX_REPORTS_ENABLED', 'true');
      const { GET: figures } = await import('@/app/api/analytics/inbox-reports/route');
      const { GET: chats } = await import('@/app/api/analytics/inbox-reports/unanswered/route');
      const query = '?preset=custom&from=2026-11-01&to=2026-11-30';
      const get = async (path: '' | '/unanswered', user = viewer) => {
        const response = await (path ? chats : figures)(await signedRequest(user, 'GET', `/api/analytics/inbox-reports${path}${query}`));
        return { status: response.status, body: await response.json() };
      };
      try {
        expect((await get('')).body.inbox.unanswered).toBe(3);
        expect((await get('/unanswered')).body.rows).toHaveLength(3);
        await setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', chats: 'none' } });
        const own = await get('');
        expect(own.status).toBe(200);
        expect(own.body.inbox.numbers.map((l: { key: string }) => l.key)).toEqual(['hidden']);
        expect((await get('/unanswered')).status).toBe(403);
        await setCustomRole(viewer, { base: 'admin', access: { reports: 'none', chats: 'admin' } });
        for (const path of ['', '/unanswered'] as const) expect((await get(path)).status).toBe(403);
        // Manage in Reports does not open more chats than the chats level does.
        await settings(ZONE, {}, 'assigned_or_team');
        await setCustomRole(viewer, { base: 'admin', access: { reports: 'admin', chats: 'viewer' } });
        expect((await get('/unanswered')).body.rows.map((row: { id: string }) => row.id)).toEqual([free]);
      } finally {
        vi.stubEnv('INBOX_REPORTS_ENABLED', '');
        await setCustomRole(viewer, null);
        await settings(ZONE, {}, 'all');
      }
    });

    it('a bulk action on the list leaves alone what the member can no longer see', async () => {
      const seen = (await list(agent)).rows.map((row) => row.id);
      expect(seen).toHaveLength(3);
      await settings(ZONE, {}, 'assigned_or_team');
      const { POST } = await import('@/app/api/inbox/conversations/bulk/route');
      const labelId = (await q<{ id: string }>("INSERT INTO conversation_labels(account_id,name,color) VALUES($1,'Call back','red') RETURNING id::text AS id", [A]))[0].id;
      const post = async (user: FixtureUser, target: string[]) => {
        const response = await POST(await signedRequest(user, 'POST', '/api/inbox/conversations/bulk', { action: { type: 'label', labelId }, target: { ids: target } }));
        return { status: response.status, body: await response.json() };
      };
      expect(await post(agent, [...seen, elsewhere])).toMatchObject({ status: 200, body: { matched: 2, changed: 2 } });
      expect((await post(agent, [...seen, elsewhere])).body.refusedIds.sort()).toEqual([others, elsewhere].sort());
      expect((await q('SELECT conversation_id::text AS id FROM conversation_label_links WHERE label_id=$1', [labelId])).map((row) => row.id).sort()).toEqual([mine, free].sort());
      expect((await post(viewer, seen)).status).toBe(403);
      await settings(ZONE, {}, 'all');
    });
  });
});
