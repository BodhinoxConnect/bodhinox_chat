/// <reference types="vite/client" />
// A person's figures per WhatsApp number (backlog 315) on PostgreSQL as the app role: the lines against hand-made chats and against
// the present report's own totals, whose numbers a member gets named, other workspaces, and the route with the switch on and off.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { memberDetail, teamStats, type InsightFilters, type MemberNumberRow } from './insights';
import { parseRange } from './range';

vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const ZONE = 'Asia/Kathmandu'; // UTC+5:45
const PERIOD = { preset: 'custom', from: '2026-11-01', to: '2026-11-30' };
const range = parseRange(PERIOD, ZONE, new Date('2026-12-20T12:00:00Z'));

describe.skipIf(!fixtureDatabaseUrls())('figures per number on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let A = '', main = '', second = '';
  let agent: FixtureUser, viewer: FixtureUser, admin: FixtureUser;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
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
  /** A chat of `person`; `replies` are the seconds they took after each customer message, on successive days. */
  const chat = async (person: FixtureUser, over: { number?: string | null; channel?: string; resolved?: boolean; replies?: number[]; failed?: boolean }) => {
    const id = randomUUID(), account = person.context.accountId, channel = over.channel ?? 'whatsapp';
    const [contact] = await raw('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
      [account, person.userId, 'Numbers customer', `9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
    await raw(`INSERT INTO conversations(id,account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,web_widget_id,assigned_agent_id,created_at,resolved_at,lifecycle_state,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$3,'2026-11-02T00:00:00Z',$9,$10,$11)`, [id, account, person.userId, contact.id, channel, channel === 'whatsapp' ? over.number ?? null : null,
      channel === 'instagram' ? randomUUID() : null, channel === 'webchat' ? randomUUID() : null, over.resolved ? '2026-11-20T10:00:00Z' : null, over.resolved ? 'resolved' : 'bot', over.resolved ? 'closed' : 'open']);
    const say = (sender: string, at: number, status = 'delivered') => raw(`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at)
      VALUES($1,$2,$3,$4,'text','x',$5,$6,$7)`, [account, id, sender, sender === 'agent' ? person.userId : null, status, `wamid.${randomUUID()}`, new Date(at)]);
    for (const [i, seconds] of (over.replies ?? []).entries()) {
      const at = Date.parse('2026-11-03T06:00:00Z') + i * 86_400_000;
      await say('customer', at);
      await say('agent', at + seconds * 1000);
    }
    if (over.failed) await say('agent', Date.parse('2026-11-15T06:00:00Z'), 'failed');
    return id;
  };
  /** Limits a member to these numbers. */
  const limitTo = async (user: FixtureUser, numbers: string[] | null) => {
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, user.userId]);
    if (!numbers) return;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, user.userId]);
    for (const number of numbers) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, user.userId, number]);
  };
  const detail = (reader: FixtureUser, person: FixtureUser, filters: InsightFilters = {}) =>
    withTenant(reader.context, (tx) => memberDetail(tx, reader.context.accountId, range, person.userId, filters));
  const lines = async (reader: FixtureUser, person = agent, filters: InsightFilters = {}) => {
    const d = (await detail(reader, person, filters))!;
    const sum = (key: 'handled' | 'msgs' | 'resolved') => d.numbers!.reduce((n, line) => n + line[key], 0);
    // The lines are the whole of the figures the page shows today.
    expect({ handled: sum('handled'), msgs: sum('msgs'), resolved: sum('resolved') })
      .toEqual({ handled: d.totals.handled, msgs: d.totals.msgs, resolved: d.totals.resolved });
    const row = (await withTenant(reader.context, (tx) => teamStats(tx, reader.context.accountId, range, filters))).find((m) => m.userId === person.userId)!;
    expect({ handled: row.handled, msgs: row.msgs, resolved: row.resolved, frtMedian: row.frtMedian })
      .toEqual({ handled: d.totals.handled, msgs: d.totals.msgs, resolved: d.totals.resolved, frtMedian: d.totals.frtMedian });
    return Object.fromEntries(d.numbers!.map(({ key, ...line }) => [key, line])) as Record<string, Omit<MemberNumberRow, 'key'>>;
  };
  const get = async (user: FixtureUser, person: string) => {
    const { GET } = await import('@/app/api/analytics/team/route');
    const response = await GET(await signedRequest(user, 'GET', `/api/analytics/team?preset=custom&from=${PERIOD.from}&to=${PERIOD.to}&member=${person}`));
    return { status: response.status, body: await response.json() };
  };

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'b315' });
    A = pair.a.accountId;
    main = pair.a.whatsappConfigId;
    ({ agent, viewer, admin } = pair.a.users);
    await raw('DELETE FROM messages WHERE account_id=ANY($1)', [[A, pair.b.accountId]]);
    await q("UPDATE whatsapp_config SET display_name='Shop' WHERE id=$1", [main]);
    second = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_name)
      VALUES($1,$2,$3,$4,'x','connected','Second number') RETURNING id::text AS id`, [A, pair.a.users.owner.userId, `b315-${randomUUID()}`, `b315-waba-${randomUUID()}`]))[0].id;
    await q('INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET timezone=$2', [A, ZONE]);
    await chat(agent, { number: main, resolved: true, replies: [10, 20, 60] });
    await chat(agent, { number: main, failed: true });
    await chat(agent, { number: second, replies: [600, 1000] });
    await chat(agent, { number: null, resolved: true });
    await chat(agent, { channel: 'instagram', replies: [100] });
    await chat(agent, { channel: 'webchat', resolved: true, replies: [300] });
    // None of these gives a line more: a colleague's, and chats without any work in the period.
    await chat(admin, { number: main, resolved: true, replies: [5] });
    await chat(agent, { number: second });
    await chat(viewer, { number: main });
    await chat(pair.b.users.agent, { number: pair.b.whatsappConfigId, resolved: true, replies: [7] });
  }, 120_000);
  beforeEach(() => { vi.stubEnv('TEAM_REPORTS_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) {
      await raw('DELETE FROM messages WHERE account_id=ANY($1)', [[A, pair.b.accountId]]);
      await cleanupTenants([A, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const all = () => ({
    [main]: { label: 'Shop', handled: 2, msgs: 3, resolved: 1, frtMedian: 20 },
    [second]: { label: 'Second number', handled: 1, msgs: 2, resolved: 0, frtMedian: 800 },
    none: { label: null, handled: 0, msgs: 0, resolved: 1, frtMedian: null },
    other: { label: null, handled: 2, msgs: 2, resolved: 1, frtMedian: 200 },
  });

  it('splits a person by number; the lines add up, the medians are their own', async () => {
    expect(await lines(admin)).toEqual(all());
    expect((await detail(admin, agent))!.totals.frtMedian).toBe(100);
    expect(await lines(admin, viewer)).toEqual({});
  });

  it('follows the page\'s channel and number filters', async () => {
    const { other, ...whatsapp } = all();
    expect(await lines(admin, agent, { channel: 'whatsapp' })).toEqual(whatsapp);
    expect(await lines(admin, agent, { channel: 'instagram' })).toEqual({ other: { ...other, handled: 1, msgs: 1, resolved: 0, frtMedian: 100 } });
    expect(await lines(admin, agent, { whatsappConfigId: second })).toEqual({ [second]: all()[second] });
  });

  it('puts the numbers the reader may not use into one unnamed line, with the median of all of them', async () => {
    try {
      await limitTo(viewer, [second]);
      const { [main]: shop, ...rest } = all();
      expect(await lines(viewer)).toEqual({ ...rest, hidden: { ...shop, label: null } });
      await limitTo(viewer, []);
      expect(await lines(viewer)).toEqual({ none: rest.none, other: rest.other, hidden: { label: null, handled: 3, msgs: 5, resolved: 1, frtMedian: 60 } });
      expect(await lines(viewer, agent, { whatsappConfigId: main })).toEqual({ hidden: { ...shop, label: null } });
      const { status, body } = await get(viewer, agent.userId);
      expect(status).toBe(200);
      for (const secret of [main, second, 'Shop', 'Second number']) expect(JSON.stringify(body)).not.toContain(secret);
    } finally {
      await limitTo(viewer, null);
    }
  });

  it('is for whoever sees the Team page today, and names no number to a role without Chats', async () => {
    const keys = (r: { body: { detail: { numbers: MemberNumberRow[] } } }) => r.body.detail.numbers.map((l) => l.key).sort();
    expect(keys(await get(viewer, agent.userId))).toEqual(Object.keys(all()).sort());
    try {
      await setCustomRole(viewer, { base: 'viewer', access: { reports: 'viewer', chats: 'none' } });
      expect(keys(await get(viewer, agent.userId))).toEqual(['hidden', 'none', 'other']);
      await setCustomRole(viewer, { base: 'viewer', access: { reports: 'none', chats: 'viewer' } });
      expect((await get(viewer, agent.userId)).status).toBe(403);
    } finally {
      await setCustomRole(viewer, null);
    }
  });

  it('never crosses workspaces', async () => {
    expect((await get(pair.b.users.admin, agent.userId)).status).toBe(404);
    expect((await get(admin, pair.b.users.agent.userId)).status).toBe(404);
    expect(await lines(pair.b.users.admin, pair.b.users.agent)).toEqual({ [pair.b.whatsappConfigId]: expect.objectContaining({ handled: 1, msgs: 1, resolved: 1, frtMedian: 7 }) });
  });

  it('answers as before while the switch is off', async () => {
    const { numbers, ...before } = (await get(admin, agent.userId)).body.detail;
    expect(numbers).toHaveLength(4);
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('TEAM_REPORTS_ENABLED', value);
      expect((await get(admin, agent.userId)).body.detail).toEqual(before);
    }
  });
});
