// Phase 11 T4 on a real PostgreSQL: comment private replies. One reply per
// comment (database unique key + the outbound intent), the 7-day window, an
// ambiguous outcome recorded as 'unknown' and never sent again, throttles
// and the hourly guard re-queued, and nothing at all while Instagram is off.
// Meta is never called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { updateAutomationSettings } from './automation-settings';
import { PRIVATE_REPLY_HOURLY_GUARD, runPrivateReply } from './private-reply';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let igA = '', igB = '', ruleA = '';
let commentSeq = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// No recipient_id: the commenter's IGSID is the comment's sender id here (Instagram Login); comment-flow tests cover a different one.
const sent = () => json(200, { message_id: `mid.${randomUUID()}` });

async function addEvent(input: { accountId?: string; instagramAccountId?: string; ruleId?: string | null; ageMs?: number; status?: string } = {}) {
  const commentId = `18${seed}${String(++commentSeq).padStart(4, '0')}`;
  const row = (await owner.query(
    `INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,rule_id,received_at,private_reply_status)
     VALUES($1,$2,$3,'17000000001',$4,$5,now() - make_interval(secs => $6::double precision / 1000),$7) RETURNING id`,
    [input.accountId ?? accountA, input.instagramAccountId ?? igA, commentId, `96${seed}`,
      input.ruleId === undefined ? ruleA : input.ruleId, input.ageMs ?? 60_000, input.status ?? 'queued'],
  )).rows[0];
  return { eventId: row.id as string, commentId };
}
const eventOf = async (id: string) => (await owner.query(
  'SELECT private_reply_status AS status, private_reply_at FROM instagram_comment_events WHERE id=$1', [id])).rows[0] as
  { status: string; private_reply_at: Date | null };
const intentOf = async (accountId: string, commentId: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountId}:ig_private_reply:${commentId}`])).rows[0]?.status ?? null;
const jobsFor = async (eventId: string) => (await owner.query(
  "SELECT dedupe_key FROM jobs WHERE type='instagram.private_reply' AND payload->>'eventId'=$1", [eventId])).rows.map((r) => r.dedupe_key as string);
const pgCode = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code ?? 'error');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram private replies on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Reply test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Reply A',$2),($3,'Reply B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    const scopes = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
    const addAccount = async (accountId: string, userId: string, igUserId: string) => (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [accountId, igUserId, encrypt('test-only-ig-token'), scopes, userId])).rows[0].id as string;
    igA = await addAccount(accountA, ownerA, `81${seed}`);
    igB = await addAccount(accountB, ownerB, `82${seed}`);
    ruleA = (await owner.query(
      `INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id)
       VALUES($1,$2,ARRAY['price'],'Thanks! We sent you the details.',$3) RETURNING id`, [accountA, igA, ownerA])).rows[0].id;
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('sends one private reply to the comment and never a second', async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    const { eventId, commentId } = await addEvent();
    expect(await runPrivateReply(accountA, { eventId })).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(`/81${seed}/messages`);
    expect(JSON.parse(String(init.body))).toEqual({ recipient: { comment_id: commentId }, message: { text: 'Thanks! We sent you the details.' } });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-only-ig-token');
    expect(await eventOf(eventId)).toMatchObject({ status: 'sent', private_reply_at: expect.any(Date) });
    expect(await intentOf(accountA, commentId)).toBe('accepted');

    // A replayed job does nothing.
    expect(await runPrivateReply(accountA, { eventId })).toBe('noop');
    // Even forced back to queued, the accepted intent is not sent again.
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [eventId]);
    expect(await runPrivateReply(accountA, { eventId })).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a second row for the same comment in the database', async () => {
    const { commentId } = await addEvent();
    expect(await pgCode(owner.query(
      `INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,private_reply_status) VALUES($1,$2,$3,'queued')`,
      [accountA, igA, commentId]))).toBe('23505');
  });

  it('expires a comment older than 7 days without calling Meta', async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    const { eventId, commentId } = await addEvent({ ageMs: 7 * 24 * 3600_000 + 60_000 });
    expect(await runPrivateReply(accountA, { eventId })).toBe('expired');
    expect((await eventOf(eventId)).status).toBe('expired');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await intentOf(accountA, commentId)).toBeNull();
  });

  it('records an ambiguous outcome as unknown and never sends it again', async () => {
    const fetchMock = vi.fn(async () => json(500, { error: { message: 'internal', code: 2 } }));
    vi.stubGlobal('fetch', fetchMock);
    const { eventId, commentId } = await addEvent();
    expect(await runPrivateReply(accountA, { eventId })).toBe('unknown');
    expect((await eventOf(eventId)).status).toBe('unknown');
    expect(await intentOf(accountA, commentId)).toBe('unknown');
    expect(await runPrivateReply(accountA, { eventId })).toBe('noop');
    // Forced back to queued: the unknown intent blocks the send; nothing is cleared.
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [eventId]);
    fetchMock.mockImplementation(async () => sent());
    expect(await runPrivateReply(accountA, { eventId })).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await intentOf(accountA, commentId)).toBe('unknown');
  });

  it('re-queues a throttled reply and sends it on the next run', async () => {
    const fetchMock = vi.fn(async () => json(429, { error: { message: 'slow down', code: 4 } }));
    vi.stubGlobal('fetch', fetchMock);
    const { eventId, commentId } = await addEvent();
    expect(await runPrivateReply(accountA, { eventId })).toBe('throttled');
    expect((await eventOf(eventId)).status).toBe('queued');
    expect(await intentOf(accountA, commentId)).toBe('failed');
    expect((await jobsFor(eventId)).some((key) => key.startsWith(`igpr:${eventId}:throttle:`))).toBe(true);
    fetchMock.mockImplementation(async () => sent());
    expect(await runPrivateReply(accountA, { eventId })).toBe('sent');
    expect(await intentOf(accountA, commentId)).toBe('accepted');
  });

  it('marks a Meta rejection and an invalid token, and stops', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: { message: 'no', code: 10, error_subcode: 2534022 } })));
    const rejected = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: rejected.eventId })).toBe('rejected');
    expect((await eventOf(rejected.eventId)).status).toBe('rejected');

    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { message: 'expired', code: 190 } })));
    const expired = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: expired.eventId })).toBe('rejected');
    expect((await owner.query('SELECT status,last_error_code FROM instagram_accounts WHERE id=$1', [igA])).rows[0])
      .toEqual({ status: 'token_invalid', last_error_code: '190' });
    // While the token is invalid nothing is sent.
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    const later = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: later.eventId })).toBe('rejected');
    expect(fetchMock).not.toHaveBeenCalled();
    // The token_invalid change notifies each owner/admin once (workspace A has one owner).
    expect((await owner.query(
      "SELECT user_id::text AS user_id FROM notifications WHERE instagram_account_id=$1 AND type='instagram_account_health'", [igA])).rows)
      .toEqual([{ user_id: ownerA }]);
    await owner.query("UPDATE instagram_accounts SET status='active', last_error_code=NULL WHERE id=$1", [igA]);
    await owner.query("DELETE FROM notifications WHERE instagram_account_id=$1", [igA]);
  });

  it('a 190 for a token replaced by a reconnect meanwhile leaves the account active and notifies nobody', async () => {
    const fresh = encrypt('test-only-ig-token-fresh');
    vi.stubGlobal('fetch', vi.fn(async () => {
      // An admin reconnects while the send with the old token is in flight.
      await owner.query('UPDATE instagram_accounts SET access_token_enc=$1 WHERE id=$2', [fresh, igA]);
      return json(401, { error: { message: 'expired', code: 190 } });
    }));
    const { eventId } = await addEvent();
    try {
      expect(await runPrivateReply(accountA, { eventId })).toBe('rejected');
      expect((await owner.query('SELECT status, access_token_enc FROM instagram_accounts WHERE id=$1', [igA])).rows[0])
        .toEqual({ status: 'active', access_token_enc: fresh });
      expect((await owner.query(
        "SELECT count(*)::int AS n FROM notifications WHERE instagram_account_id=$1 AND type='instagram_account_health'", [igA])).rows[0].n)
        .toBe(0);
    } finally {
      await owner.query("UPDATE instagram_accounts SET status='active', last_error_code=NULL, access_token_enc=$1 WHERE id=$2",
        [encrypt('test-only-ig-token'), igA]);
    }
  });

  it('refuses without the comments scope, a switched-off rule or no rule', async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    await owner.query("UPDATE instagram_accounts SET scopes=ARRAY['instagram_business_basic','instagram_business_manage_messages'] WHERE id=$1", [igA]);
    const noScope = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: noScope.eventId })).toBe('rejected');
    await owner.query("UPDATE instagram_accounts SET scopes=scopes || ARRAY['instagram_business_manage_comments'] WHERE id=$1", [igA]);

    await owner.query('UPDATE instagram_comment_rules SET active=false WHERE id=$1', [ruleA]);
    const ruleOff = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: ruleOff.eventId })).toBe('no_rule');
    await owner.query('UPDATE instagram_comment_rules SET active=true WHERE id=$1', [ruleA]);

    const noRule = await addEvent({ ruleId: null });
    expect(await runPrivateReply(accountA, { eventId: noRule.eventId })).toBe('no_rule');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it(`re-queues at ${PRIVATE_REPLY_HOURLY_GUARD} replies in the last hour`, async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    // Account B's own hour is full; account A's count is separate.
    await owner.query(
      `INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,private_reply_status,private_reply_at)
       SELECT $1,$2,'19' || $3 || lpad(g::text,5,'0'),'sent',now() - interval '10 minutes' FROM generate_series(1,$4::int) g`,
      [accountB, igB, seed, PRIVATE_REPLY_HOURLY_GUARD]);
    const full = await addEvent({ accountId: accountB, instagramAccountId: igB, ruleId: null });
    const ruleB = (await owner.query(
      `INSERT INTO instagram_comment_rules(account_id,instagram_account_id,reply_text) VALUES($1,$2,'Hi') RETURNING id`, [accountB, igB])).rows[0].id;
    await owner.query('UPDATE instagram_comment_events SET rule_id=$1 WHERE id=$2', [ruleB, full.eventId]);
    expect(await runPrivateReply(accountB, { eventId: full.eventId })).toBe('rate_limited');
    expect((await eventOf(full.eventId)).status).toBe('queued');
    expect((await jobsFor(full.eventId)).some((key) => key.startsWith(`igpr:${full.eventId}:rate:`))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const other = await addEvent();
    expect(await runPrivateReply(accountA, { eventId: other.eventId })).toBe('sent');
  });

  it('an owner limit holds the next DM back and sends it once an hour later; with the switch off it is ignored (igp-b)', async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    await owner.query("UPDATE instagram_comment_events SET private_reply_at=now() - interval '2 hours' WHERE account_id=$1 AND private_reply_at IS NOT NULL", [accountA]);
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=2 WHERE id=$1', [igA]);
    try {
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
      for (let i = 0; i < 2; i++) expect(await runPrivateReply(accountA, { eventId: (await addEvent()).eventId })).toBe('sent');
      const third = await addEvent();
      expect(await runPrivateReply(accountA, { eventId: third.eventId })).toBe('rate_limited');
      expect((await eventOf(third.eventId)).status).toBe('queued');
      expect(await intentOf(accountA, third.commentId)).toBeNull();
      expect(await jobsFor(third.eventId)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const later = new Date(Date.now() + 61 * 60_000);
      expect(await runPrivateReply(accountA, { eventId: third.eventId }, later)).toBe('sent');
      expect(await runPrivateReply(accountA, { eventId: third.eventId }, later)).toBe('noop');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', '');
      expect(await runPrivateReply(accountA, { eventId: (await addEvent()).eventId })).toBe('sent');
    } finally {
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA]);
    }
  });

  describe('a low owner limit and a big queue (igp-b)', () => {
    const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
    type Job = { id: string; event_id: string; run_at: Date };
    const pendingJobs = async (events: string[]) => (await owner.query<Job>(`SELECT id, payload->>'eventId' AS event_id, run_at FROM jobs
      WHERE type='instagram.private_reply' AND status='pending' AND payload->>'eventId' = ANY($1::text[]) ORDER BY run_at, id`, [events])).rows;
    /** Runs the queue as the worker would, on a clock that jumps from one due job to the next, a few seconds late each time. */
    const drain = async (events: string[], clock: { now: number }, until = Infinity) => {
      const ran: { event: string; at: number; outcome: string }[] = [];
      for (;;) {
        const [job] = await pendingJobs(events);
        if (!job || job.run_at.getTime() > until) return ran;
        clock.now = Math.max(clock.now + 2_000, job.run_at.getTime() + 3_000);
        await owner.query("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
        ran.push({ event: job.event_id, at: clock.now, outcome: await runPrivateReply(accountA, { eventId: job.event_id }, new Date(clock.now)) });
        if (ran.length > 2000) throw new Error('The queue does not drain');
      }
    };
    const queueUp = async (count: number, clock: { now: number }, ageMs = 0) => {
      const ids: string[] = [], first: string[] = [];
      for (let i = 0; i < count; i++) {
        const { eventId } = await addEvent({ ageMs: ageMs + (count - i) * 1000 });
        ids.push(eventId);
        clock.now += 100;
        first.push(await runPrivateReply(accountA, { eventId }, new Date(clock.now)));
      }
      return { ids, first };
    };
    const slots = async (ids: string[]) => (await owner.query<{ id: string; until: Date | null }>(
      'SELECT id, private_reply_wait_until AS until FROM instagram_comment_events WHERE id=ANY($1::uuid[]) ORDER BY received_at, id', [ids])).rows.map((r) => r.until?.getTime() ?? 0);
    beforeEach(async () => {
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
      await owner.query("DELETE FROM jobs WHERE tenant_id=$1 AND type='instagram.private_reply'", [accountA]);
      await owner.query('DELETE FROM instagram_comment_events WHERE account_id=$1', [accountA]);
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=3 WHERE id=$1', [igA]);
    });
    afterEach(async () => { await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [igA]); });

    it('sends every DM once, in order, within the limit, with few jobs', async () => {
      const fetchMock = vi.fn(async () => sent());
      vi.stubGlobal('fetch', fetchMock);
      const clock = { now: Date.now() };
      const { ids, first } = await queueUp(40, clock);
      expect(first.filter((o) => o === 'sent')).toHaveLength(3);
      // One job per waiting DM, and never more than the limit due in the same hour.
      const due = (await pendingJobs(ids)).map((j) => j.run_at.getTime());
      expect(due).toHaveLength(37);
      for (const at of due) expect(due.filter((d) => d >= at && d < at + HOUR).length).toBeLessThanOrEqual(3);
      const ran = await drain(ids, clock);
      expect(ran.filter((r) => r.outcome === 'sent').map((r) => r.event)).toEqual(ids.slice(3));
      expect(ran.length).toBeLessThanOrEqual(37 * 2);
      const times = ran.filter((r) => r.outcome === 'sent').map((r) => r.at);
      for (const at of times) expect(times.filter((d) => d > at - HOUR && d <= at).length).toBeLessThanOrEqual(3);
      expect(fetchMock).toHaveBeenCalledTimes(40);
    });

    it('a new comment waits behind the queue instead of taking the next free slot', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => sent()));
      const clock = { now: Date.now() };
      const { ids } = await queueUp(5, clock);
      const late = await addEvent({ ageMs: 0 });
      // The first three have left the hour; the two waiting DMs are due in under a minute.
      const now = clock.now + HOUR + 10_000;
      expect(await runPrivateReply(accountA, { eventId: late.eventId }, new Date(now))).toBe('sent');
      const later = await addEvent({ ageMs: -1000 });
      expect(await runPrivateReply(accountA, { eventId: later.eventId }, new Date(now))).toBe('rate_limited');
      expect((await slots([later.eventId]))[0]).toBeGreaterThan(Math.max(...await slots(ids.slice(3))) + 50 * MIN);
    });

    it('a repeated job for a waiting DM adds nothing', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => sent()));
      const clock = { now: Date.now() };
      const { ids } = await queueUp(4, clock);
      for (let i = 0; i < 3; i++) expect(await runPrivateReply(accountA, { eventId: ids[3] }, new Date(clock.now + i * 11 * MIN))).toBe('rate_limited');
      expect(await pendingJobs(ids)).toHaveLength(1);
    });

    it('what cannot go out within 7 days is marked expired, and nothing stays waiting', async () => {
      const fetchMock = vi.fn(async () => sent());
      vi.stubGlobal('fetch', fetchMock);
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [igA]);
      const clock = { now: Date.now() };
      // Comments that are already 6 days and 20 hours old: about 4 hours are left.
      const { ids } = await queueUp(10, clock, 7 * DAY - 4 * HOUR);
      const ran = await drain(ids, clock);
      const statuses = (await owner.query<{ s: string }>('SELECT private_reply_status AS s FROM instagram_comment_events WHERE id=ANY($1::uuid[]) ORDER BY received_at', [ids])).rows.map((r) => r.s);
      expect(statuses).toEqual([...Array(4).fill('sent'), ...Array(6).fill('expired')]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(ran.length).toBeLessThanOrEqual(18);
    });

    it('a higher limit moves the waiting DMs forward at once; each still goes out once', async () => {
      const fetchMock = vi.fn(async () => sent());
      vi.stubGlobal('fetch', fetchMock);
      const clock = { now: Date.now() };
      const { ids } = await queueUp(12, clock);
      const before = await slots(ids.slice(3));
      await updateAutomationSettings({ accountId: accountA, userId: ownerA, role: 'owner' }, igA, { dmHourlyLimit: 8 });
      const after = await slots(ids.slice(3));
      // 3 sent this hour leave room for 5 now; the other 4 come an hour after the DMs that free their places.
      expect(after.filter((at) => at <= Date.now() + 1000)).toHaveLength(5);
      expect(Math.max(...after)).toBeLessThan(Math.max(...before));
      const ran = await drain(ids, clock);
      expect(ran.filter((r) => r.outcome === 'sent')).toHaveLength(9);
      expect(fetchMock).toHaveBeenCalledTimes(12);
      expect(Math.max(...ran.filter((r) => r.outcome === 'sent').map((r) => r.at)) - clock.now).toBeLessThanOrEqual(0);
    });

    it('a waiting DM whose run has ended holds no place', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => sent()));
      const clock = { now: Date.now() };
      await queueUp(3, clock);
      const flow = (await owner.query("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,'Ended','manual','{}','start') RETURNING id", [accountA, ownerA])).rows[0].id;
      const run = (await owner.query("INSERT INTO flow_runs(account_id,flow_id,user_id,status) VALUES($1,$2,$3,'cancelled') RETURNING id", [accountA, flow, ownerA])).rows[0].id;
      for (let i = 0; i < 6; i++) await owner.query('UPDATE instagram_comment_events SET flow_run_id=$2, private_reply_wait_until=$3 WHERE id=$1',
        [(await addEvent()).eventId, run, new Date(clock.now + 5 * HOUR)]);
      const { eventId } = await addEvent({ ageMs: 0 });
      await runPrivateReply(accountA, { eventId }, new Date(clock.now));
      expect((await slots([eventId]))[0]).toBeLessThan(clock.now + 62 * MIN);
    });
  });

  it('cannot reach another workspace\'s event', async () => {
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    const { eventId } = await addEvent();
    expect(await runPrivateReply(accountB, { eventId })).toBe('noop');
    expect((await eventOf(eventId)).status).toBe('queued');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing while Instagram is off', async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'false');
    const fetchMock = vi.fn(async () => sent());
    vi.stubGlobal('fetch', fetchMock);
    const { eventId, commentId } = await addEvent();
    expect(await runPrivateReply(accountA, { eventId })).toBe('disabled');
    expect((await eventOf(eventId)).status).toBe('queued');
    expect(await intentOf(accountA, commentId)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
