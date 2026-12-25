// v2.0-d call history on PostgreSQL as the app role: tenancy, who sees which call, the returned rule, paging, masking,
// the export and the contact timeline's calls.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { contactTimeline } from '@/lib/events/timeline';
import {
  exportCallsCsv, listCalls, listContactCallsBetween, listConversationCalls, missedConversationIds, parseCallFilter, type CallListItem,
} from './call-list';
import { CallError } from './errors';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), scopedA = randomUUID(), maskedA = randomUUID(), viewerA = randomUUID(), mateA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, scopedA, maskedA, viewerA, mateA, ownerB];
const seed = String(Date.now()).slice(-8);
const as = (userId: string, role: AccountRole = 'agent', accountId = A) => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), agent = as(agentA), scoped = as(scopedA), masked = as(maskedA), viewer = as(viewerA, 'viewer');
const otherOwner = as(ownerB, 'owner', B);
const phoneA = `+9198${seed}`;
/** Newest of the seeded times; calls are placed minutes before it. */
const BASE = Date.now() - 60 * 60_000;
const at = (minutesBefore: number) => new Date(BASE - minutesBefore * 60_000);

let db: pg.Client;
let main: string, second: string, numberB: string;
let seq = 0;
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];

interface Chat { contact: string; conversation: string }
async function chat(options: { number?: string; assignee?: string | null; phone?: string; account?: string; user?: string } = {}): Promise<Chat> {
  const account = options.account ?? A, user = options.user ?? ownerA;
  const contact = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, options.phone ?? `+9177${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, `Caller ${seq}`])).id as string;
  const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, contact, options.number ?? (account === A ? main : numberB), options.assignee ?? null])).id as string;
  return { contact, conversation };
}

interface Seed { status?: string; direction?: string; minutes?: number; startedAt?: Date | string; talk?: number; answeredBy?: string; number?: string; account?: string }
/** A call of a chat (or of nobody), `minutes` before BASE; `talk` makes it an answered, completed call. */
async function call(target: Partial<Chat> | null, options: Seed = {}): Promise<string> {
  const started = options.startedAt ?? at(options.minutes ?? 0);
  const answered = options.talk !== undefined;
  const account = options.account ?? A;
  return (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,
      started_at,accepted_at,ended_at,duration_seconds,last_event_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,
      CASE WHEN $10 THEN $9::timestamptz + interval '5 seconds' END,
      $9::timestamptz + CASE WHEN $10 THEN make_interval(secs => 5 + $11::int) ELSE interval '20 seconds' END,
      CASE WHEN $10 THEN $11::int END, $9::timestamptz) RETURNING id`,
  [account, options.number ?? (account === A ? main : numberB), `wacid.v2d.${seed}.${++seq}`, options.direction ?? 'inbound',
    options.status ?? (answered ? 'completed' : 'missed'), target?.contact ?? null, target?.conversation ?? null, options.answeredBy ?? null,
    started, answered, options.talk ?? 0])).id as string;
}

const filter = (query = '') => parseCallFilter(new URLSearchParams(query));
const list = async (ctx: ReturnType<typeof as>, query = '') => (await listCalls(ctx, filter(query))).calls;
const ids = (calls: CallListItem[]) => calls.map((c) => c.id);
async function pagesOf(ctx: ReturnType<typeof as>, query: string): Promise<CallListItem[]> {
  const out: CallListItem[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const page = await listCalls(ctx, filter(`${query}${cursor ? `&cursor=${cursor}` : ''}`));
    out.push(...page.calls);
    cursor = page.next_cursor;
    if (!cursor) return out;
  }
  throw new Error('paging did not end');
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('call history on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Olu Agent', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Calls A',$2),($3,'Calls B',$4)", [A, ownerA, B, ownerB]);
    await db.query(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES ($1,$2,'owner',false),($1,$3,'agent',false),
      ($1,$4,'agent',false),($1,$5,'agent',true),($1,$6,'viewer',false),($1,$7,'agent',false),($8,$9,'owner',false)`,
    [A, ownerA, agentA, scopedA, maskedA, viewerA, mateA, B, ownerB]);
    await db.query("INSERT INTO profiles(user_id,account_id,full_name,email,account_role) VALUES($1,$2,'Olu Agent',$3,'agent') ON CONFLICT DO NOTHING", [agentA, A, `${agentA}@example.invalid`]);
    const number = async (account: string, user: string, name: string) => (await one(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name) VALUES($1,$2,$3,'unused','connected',$4) RETURNING id",
      [account, user, `7${++seq}${seed}`, name])).id as string;
    main = await number(A, ownerA, 'Main line');
    second = await number(A, ownerA, 'Second line');
    numberB = await number(B, ownerB, 'B line');
    await db.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await db.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, second]);
  });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { process.env.WHATSAPP_CALLING_ENABLED = 'true'; });
  afterEach(async () => {
    delete process.env.WHATSAPP_CALLING_ENABLED;
    await db.query('DELETE FROM whatsapp_calls WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await db.query('DELETE FROM contacts WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await db.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    await db.query('DELETE FROM audit_logs WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });

  it('shapes a call, filters, and never returns a Meta id or SDP', async () => {
    const c = await chat({ phone: phoneA });
    const answered = await call(c, { minutes: 10, talk: 65, answeredBy: agentA });
    const outgoing = await call(c, { minutes: 5, direction: 'outbound', talk: 30, number: second });
    const missed = await call(c, { minutes: 1 });
    const [first] = await list(owner, `agent_id=${agentA}`);
    expect(first).toEqual({
      id: answered, direction: 'inbound', status: 'completed', started_at: at(10).toISOString(),
      accepted_at: new Date(at(10).getTime() + 5000).toISOString(), ended_at: new Date(at(10).getTime() + 70_000).toISOString(),
      duration_seconds: 65, ring_seconds: 5, returned: null, conversation_id: c.conversation,
      contact: { id: c.contact, name: expect.stringMatching(/^Caller/), phone: phoneA }, number: { id: main, label: 'Main line' },
      answered_by: { id: agentA, name: 'Olu Agent' },
    });
    expect((await list(owner))[0]).toMatchObject({ id: missed, ring_seconds: 20, duration_seconds: null, returned: false, answered_by: null });
    expect(ids(await list(owner, 'tab=incoming'))).toEqual([missed, answered]);
    expect(ids(await list(owner, 'tab=outgoing'))).toEqual([outgoing]);
    expect(ids(await list(owner, `number_id=${second}`))).toEqual([outgoing]);
    expect(ids(await list(owner, `from=${at(5).toISOString()}&to=${at(1).toISOString()}`))).toEqual([outgoing]);
    expect(ids(await listConversationCalls(owner, c.conversation))).toEqual([missed, outgoing, answered]);
    expect(JSON.stringify(await list(owner))).not.toMatch(/wacid|sdp|meta_/);
  });

  it('says which missed calls came in outside calling hours (left-a), and nothing on the others', async () => {
    const target = await chat();
    const inside = await call(target, { minutes: 2 }), outside = await call(target, { minutes: 1 });
    await db.query('UPDATE whatsapp_calls SET outside_hours=true WHERE id=$1', [outside]);
    const calls = await list(owner);
    expect(calls.find((c) => c.id === outside)?.outside_hours).toBe(true);
    expect(calls.find((c) => c.id === inside)).not.toHaveProperty('outside_hours');
    await expect(db.query("UPDATE whatsapp_calls SET status='rejected' WHERE id=$1", [outside])).rejects.toThrow(/outside_hours_check/);
    await db.query('DELETE FROM whatsapp_calls WHERE id=ANY($1::uuid[])', [[inside, outside]]);
  });

  it('gives an answered call whose end is unknown no made-up talk time', async () => {
    const c = await chat();
    await call(c, { talk: 14_400, status: 'unknown' });
    expect((await list(owner))[0]).toMatchObject({ status: 'unknown', duration_seconds: null, ring_seconds: 5 });
  });

  it("keeps each workspace's calls to itself in every read", async () => {
    const a = await chat(), b = await chat({ account: B, user: ownerB });
    const inA = await call(a), inB = await call(b, { account: B });
    expect(ids(await list(owner))).toEqual([inA]);
    expect(ids(await list(otherOwner))).toEqual([inB]);
    expect(await missedConversationIds(owner)).toEqual([a.conversation]);
    expect(await list(owner, `conversation_id=${b.conversation}`)).toEqual([]);
    expect(await list(owner, `contact_id=${b.contact}`)).toEqual([]);
    expect(await list(owner, `number_id=${numberB}`)).toEqual([]);
    expect(await listConversationCalls(owner, b.conversation)).toEqual([]);
    expect(await withTenant(owner, (tx) => listContactCallsBetween(tx, owner, b.contact, { before: null, after: null }))).toEqual([]);
    expect(await contactTimeline(owner, b.contact, null)).toBeNull();
    const { csv, rows } = await exportCallsCsv(owner, filter());
    expect(rows).toBe(1);
    expect(csv).toContain(inA);
    expect(csv).not.toContain(inB);
  });

  it('shows a member exactly the calls of the conversations they see', async () => {
    const onMain = await chat(), onSecond = await chat({ number: second }), mates = await chat({ assignee: mateA }), mine = await chat({ assignee: agentA });
    const all = {
      main: await call(onMain, { minutes: 4 }), second: await call(onSecond, { minutes: 3, number: second }),
      mates: await call(mates, { minutes: 2 }), mine: await call(mine, { minutes: 1 }), nobody: await call(null, { minutes: 0 }),
    };
    expect(ids(await list(owner))).toEqual([all.nobody, all.mine, all.mates, all.second, all.main]);
    // No conversation and not answered by them: owners and admins only. A number-limited agent: the granted number only.
    expect(ids(await list(agent))).toEqual([all.mine, all.mates, all.second, all.main]);
    expect(ids(await list(viewer))).toEqual([all.mine, all.mates, all.second, all.main]);
    expect(ids(await list(scoped))).toEqual([all.second]);
    expect(await missedConversationIds(scoped)).toEqual([onSecond.conversation]);
    // Agent visibility: not a call whose chat belongs to someone outside their team.
    await db.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    expect(ids(await list(agent))).toEqual([all.mine, all.second, all.main]);
    expect(await listConversationCalls(agent, mates.conversation)).toEqual([]);
    expect((await contactTimeline(agent, mates.contact, null))!.calls).toEqual([]);
    expect(await missedConversationIds(agent)).not.toContain(mates.conversation);
    expect(await list(owner)).toHaveLength(5);
  });

  it('shows a call without a conversation to the member who answered it, while they may work on its number', async () => {
    const onMain = await call(null, { minutes: 3, talk: 20, answeredBy: agentA });
    const revoked = await call(null, { minutes: 2, talk: 20, answeredBy: scopedA });
    const granted = await call(null, { minutes: 1, talk: 20, answeredBy: scopedA, number: second });
    expect(ids(await list(agent))).toEqual([onMain]);
    expect(ids(await list(scoped))).toEqual([granted]);
    expect(await list(viewer)).toEqual([]);
    expect(ids(await list(owner))).toEqual([granted, revoked, onMain]);
  });

  it('calls a missed call returned after any later outgoing or answered call with that contact', async () => {
    const byOut = await chat(), byIn = await chat(), notYet = await chat(), early = await chat();
    const back = await call(byOut, { minutes: 30 });
    await call(byOut, { minutes: 20, direction: 'outbound', status: 'failed' });
    const again = await call(byIn, { minutes: 30 });
    await call(byIn, { minutes: 20, talk: 10 });
    const twice = await call(notYet, { minutes: 30 }), twiceLater = await call(notYet, { minutes: 20 });
    await call(early, { minutes: 40, talk: 10 });
    const after = await call(early, { minutes: 30 });
    const nobody = await call(null, { minutes: 50 });
    const returned = new Map((await list(owner, 'tab=missed')).concat((await listCalls(owner, filter(`tab=missed&cursor=${Buffer.from('{"p":1}').toString('base64url')}`))).calls)
      .map((c) => [c.id, c.returned]));
    expect(Object.fromEntries(returned)).toEqual({ [back]: true, [again]: true, [twice]: false, [twiceLater]: false, [after]: false, [nobody]: false });
    expect(new Set(await missedConversationIds(owner))).toEqual(new Set([notYet.conversation, early.conversation]));
    // Older than two days: still listed, no longer marked.
    await db.query("UPDATE whatsapp_calls SET started_at = started_at - interval '3 days', ended_at = ended_at - interval '3 days' WHERE account_id=$1", [A]);
    expect(await missedConversationIds(owner)).toEqual([]);
  });

  it('pages with no gap or repeat, unreturned missed calls first', async () => {
    const expected: string[] = [];
    const late: string[] = [];
    for (let i = 0; i < 7; i++) {
      const c = await chat();
      const id = await call(c, { minutes: i });
      if (i % 2) {
        await call(c, { startedAt: new Date(BASE + 60_000), direction: 'outbound', talk: 5 });
        late.push(id);
      } else expected.push(id);
    }
    const missed = await pagesOf(owner, 'tab=missed&limit=2');
    expect(ids(missed)).toEqual([...expected, ...late]);
    expect(missed.map((c) => c.returned)).toEqual([false, false, false, false, true, true, true]);
  });

  it('offers no further Missed page when no missed call was returned', async () => {
    const c = await chat();
    const missed = await call(c, { minutes: 2 });
    expect(await listCalls(owner, filter('tab=missed'))).toMatchObject({ calls: [{ id: missed }], next_cursor: null });
    await call(c, { minutes: 1, talk: 5 });
    const page = await listCalls(owner, filter('tab=missed'));
    expect(page.calls).toEqual([]);
    expect(ids((await listCalls(owner, filter(`tab=missed&cursor=${page.next_cursor}`))).calls)).toEqual([missed]);
  });

  it('keeps its place among calls started at the same instant or within one millisecond', async () => {
    const c = await chat();
    for (let i = 0; i < 4; i++) await call(c, { startedAt: '2027-01-01T10:00:00.000500Z' });
    for (let i = 1; i < 4; i++) await call(c, { startedAt: `2027-01-01T10:00:00.000${i}00Z` });
    const paged = ids(await pagesOf(owner, 'limit=1'));
    expect(paged).toEqual(ids(await list(owner)));
    expect(new Set(paged).size).toBe(7);
  });

  it('masks numbers for a masked member in every list', async () => {
    const c = await chat({ phone: phoneA });
    await call(c);
    const shown = [await list(masked), await listConversationCalls(masked, c.conversation), (await contactTimeline(masked, c.contact, null))!.calls!];
    for (const calls of shown) {
      expect(calls).toHaveLength(1);
      expect(calls[0].contact?.phone).toBeTruthy();
      expect(JSON.stringify(calls)).not.toContain(phoneA);
      expect(JSON.stringify(calls)).not.toContain(phoneA.slice(1));
    }
  });

  it('audits an export with the row count only, and refuses too many rows or a plan without exports', async () => {
    const c = await chat({ phone: phoneA });
    await call(c, { minutes: 2 });
    await call(c, { minutes: 1, talk: 9 });
    const { csv, rows } = await exportCallsCsv(owner, filter('tab=incoming&limit=1'));
    expect(rows).toBe(2);
    expect(csv.split('\r\n')).toHaveLength(4);
    expect(csv).toContain(phoneA);
    const audit = (await db.query("SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='calls.export'", [A])).rows;
    expect(audit).toEqual([{ user_id: ownerA, resource_id: null, metadata: { rows: 2, tab: 'incoming' } }]);
    await expect(exportCallsCsv(owner, filter(), 1)).rejects.toMatchObject({ code: 'too_many', status: 400 } satisfies Partial<CallError>);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active')", [A]);
    try {
      await expect(exportCallsCsv(owner, filter())).rejects.toThrow();
      expect((await one("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='calls.export'", [A])).n).toBe(1);
    } finally {
      await db.query('DELETE FROM account_subscriptions WHERE account_id=$1', [A]);
    }
  });

  it('reads no AI call (ca1-e): not in the list, the chat, the timeline, the missed marks, the export, nor as a call back', async () => {
    const c = await chat();
    const missed = await call(c, { minutes: 10 });
    const voice = async (minutes: number, answered: boolean) => (await one(`INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,conversation_id,
        livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,provider_confirmed_at)
      VALUES($1,'pstn','inbound',CASE WHEN $6 THEN 'completed' ELSE 'missed' END,$2,$3,$4,300,$5::timestamptz,CASE WHEN $6 THEN $5::timestamptz END,$5::timestamptz + interval '1 minute',now()) RETURNING id`,
    [A, c.contact, c.conversation, randomUUID(), at(minutes), answered])).id as string;
    try {
      const ai = [await voice(5, true), await voice(3, false)];
      const shown = [await list(owner), await list(owner, 'include=voice&source=voice'), await list(owner, 'tab=missed'), await list(owner, `contact_id=${c.contact}`),
        await listConversationCalls(owner, c.conversation), (await contactTimeline(owner, c.contact, null))!.calls!];
      for (const calls of shown) expect(calls.map((row) => [row.id, row.returned])).toEqual([[missed, false]]);
      expect(await missedConversationIds(owner)).toEqual([c.conversation]);
      const { csv, rows } = await exportCallsCsv(owner, filter());
      expect(rows).toBe(1);
      for (const id of ai) expect(csv).not.toContain(id);
    } finally {
      await db.query('DELETE FROM voice_calls WHERE account_id=$1', [A]);
    }
  });

  it('puts calls on the right page of the contact timeline', async () => {
    const c = await chat();
    const quiet = await chat();
    const onlyCall = await call(quiet);
    expect(await contactTimeline(owner, quiet.contact, null)).toMatchObject({ events: [], calls: [{ id: onlyCall }], next_cursor: null });
    // 31 events, a minute apart: the first page ends at the 30th, 29 minutes before BASE.
    for (let i = 0; i < 31; i++) {
      await db.query(`INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data,occurred_at) VALUES($1,'deal.stage_changed','deal',$2,$3,'{}',$4)`,
        [A, randomUUID(), c.contact, at(i)]);
    }
    const newest = await call(c, { startedAt: new Date(BASE + 60_000) });
    const boundary = await call(c, { minutes: 29 });
    const older = await call(c, { minutes: 29.5 }), oldest = await call(c, { minutes: 300 });
    const first = (await contactTimeline(owner, c.contact, null))!;
    expect([first.events.length, ids(first.calls!)]).toEqual([30, [newest, boundary]]);
    const next = (await contactTimeline(owner, c.contact, first.next_cursor))!;
    expect([next.events.length, ids(next.calls!), next.next_cursor]).toEqual([1, [older, oldest], null]);
    delete process.env.WHATSAPP_CALLING_ENABLED;
    expect(await contactTimeline(owner, c.contact, null)).not.toHaveProperty('calls');
  });
});
