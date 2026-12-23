// v3.0-e on PostgreSQL: the worker measures each answered wait once in the chat's open hours, the reports read it only
// while the switch is on, and neither another workspace nor the app role can touch the stored seconds.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { groupedMetrics } from './insights';
import { conversationStats } from './queries';
import { parseRange } from './range';
import { readReplyTimeInfo, resetReplyOpenTimesScheduleForTests, runReplyOpenTimes, saveReplyTimeDefault, scheduleReplyOpenTimes } from './reply-open-times';
import { agentDayRows } from './reports';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const DAY = 86_400_000, IST = 330 * 60_000;
// The last Friday at least two weeks ago, as an India day; India has no clock changes.
const friday = (() => {
  let day = Math.floor((Date.now() + IST) / DAY) - 14;
  while (new Date(day * DAY).getUTCDay() !== 5) day--;
  return day;
})();
const localDate = (offset: number) => new Date((friday + offset) * DAY).toISOString().slice(0, 10);
/** An India wall time `offset` days after that Friday (3 = Monday). */
const at = (offset: number, time: string) => new Date(`${localDate(offset)}T${time}:00+05:30`);
const THU = -1, FRI = 0, MON = 3, TUE = 4;

const nine = [{ start: '09:00', end: '18:00' }];
const office = { mon: nine, tue: nine, wed: nine, thu: nine, fri: nine };
const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const admin = { accountId: A, userId: ownerA, role: 'owner' as const };
const agent = { accountId: A, userId: agentA, role: 'agent' as const };
const adminB = { accountId: B, userId: ownerB, role: 'owner' as const };
const asWorker = <T>(accountId: string, op: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());
let db: pg.Client;
let phone = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

/** One chat: a customer message and, when given, the agent's answer. */
async function chat(account: string, user: string, asked: Date, answered: Date | null, sender = user): Promise<string> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Customer',$3) RETURNING id",
    [account, user, `1415${String(Date.now()).slice(-5)}${String(phone++).padStart(3, '0')}`])).rows[0].id;
  const id = (await q('INSERT INTO conversations(account_id,user_id,contact_id,created_at,last_message_at) VALUES($1,$2,$3,$4,$4) RETURNING id',
    [account, user, contact, asked])).rows[0].id;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at) VALUES($1,$2,'customer','text','hi','delivered',$3)", [account, id, asked]);
  if (answered)
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,created_at) VALUES($1,$2,'agent',$3,'text','hello','delivered',$4)",
      [account, id, sender, answered]);
  return id;
}
/** Another message in a chat; `at` may be a raw provider time. */
const say = (account: string, id: string, who: 'customer' | 'agent', when: Date, sender = agentA) =>
  q("INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,created_at) VALUES($1,$2,$3,$4,'text','more','delivered',$5) RETURNING id",
    [account, id, who, who === 'agent' ? sender : null, when]);
const rowsOf = async (id: string) => (await q('SELECT wait_at, reply_at, open_secs FROM first_reply_open_times WHERE conversation_id=$1 ORDER BY wait_at', [id])).rows;
const stored = async (account: string) => (await q('SELECT conversation_id::text AS id, open_secs FROM first_reply_open_times WHERE account_id=$1 ORDER BY reply_at', [account])).rows;
const cursor = async () => (await q('SELECT materialised_to AS at FROM analytics_reply_time_settings WHERE account_id=$1', [A])).rows[0].at as Date;
const hours = (account: string, week: unknown) => q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES($1,'Asia/Kolkata',$2)
  ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone, working_hours=EXCLUDED.working_hours`, [account, JSON.stringify(week)]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('business-hours first reply times on PostgreSQL', { timeout: 120_000 }, () => {
  let main: string;

  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Replies', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Replies A',$2),($3,'Replies B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
    await hours(A, office);
    await hours(B, office);
    main = await chat(A, ownerA, at(FRI, '17:50'), at(MON, '09:10'), agentA);
    await chat(A, ownerA, at(THU - 1, '17:00'), at(FRI, '10:00'), agentA); // asked before measuring started
    await chat(A, ownerA, at(FRI, '12:00'), null); // never answered
    await chat(B, ownerB, at(FRI, '17:50'), at(TUE, '09:10'));
  });
  beforeEach(() => { vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('measures nothing until an admin starts it, or while the switch is off', async () => {
    expect(await runReplyOpenTimes(A, at(MON, '10:00'))).toEqual({ measured: 0, deleted: 0 });
    expect(await withTenant(admin, (tx) => readReplyTimeInfo(tx, A))).toEqual({ since: null, defaultMeasure: 'clock' });
    expect(await saveReplyTimeDefault(admin, 'clock', at(THU, '12:00'))).toEqual({ since: localDate(THU), defaultMeasure: 'clock' });
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', '');
    expect(await runReplyOpenTimes(A, at(MON, '10:00'))).toEqual({ measured: 0, deleted: 0 });
    expect(await stored(A)).toEqual([]);
  });

  it('is started and changed by admins and owners only; the start day never moves', async () => {
    await expect(saveReplyTimeDefault(agent, 'open')).rejects.toThrow();
    expect(await saveReplyTimeDefault(admin, 'open', at(MON, '12:00'))).toEqual({ since: localDate(THU), defaultMeasure: 'open' });
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE analytics_reply_time_settings SET open_since='2020-01-01'`)).rejects.toThrow();
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE analytics_reply_time_settings SET materialised_to=now()`)).rejects.toThrow();
    expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE analytics_reply_time_settings SET default_measure='clock'`)).toBe(0);
    expect(await withTenant(adminB, (tx) => readReplyTimeInfo(tx, A))).toEqual({ since: null, defaultMeasure: 'clock' });
    const audits = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='analytics.reply_time_default_saved' ORDER BY created_at", [A]);
    expect(audits.rows.map((r) => r.metadata)).toEqual([{ measure: 'clock', started: true }, { measure: 'open', started: false }]);
  });

  it('counts Friday 17:50 to Monday 09:10 as 20 minutes, and skips waits from before the start and unanswered ones', async () => {
    expect(await runReplyOpenTimes(A, at(MON, '10:00'))).toEqual({ measured: 1, deleted: 0 });
    expect(await stored(A)).toEqual([{ id: main, open_secs: 1200 }]);
    expect(await cursor()).toEqual(at(MON, '10:00'));
    expect(await stored(B)).toEqual([]);
  });

  it('never measures a wait again, even after the hours change', async () => {
    await hours(A, {});
    expect((await runReplyOpenTimes(A, at(MON, '10:01'))).measured).toBe(0);
    expect(await stored(A)).toEqual([{ id: main, open_secs: 1200 }]);
    await hours(A, office);
  });

  it('continues after a full batch from its last reply', async () => {
    for (const time of ['11:00', '11:10', '11:20']) await chat(A, ownerA, at(MON, '10:50'), at(MON, time), agentA);
    expect((await runReplyOpenTimes(A, at(MON, '12:00'), 2, 1)).measured).toBe(2);
    expect(await cursor()).toEqual(at(MON, '11:10'));
    expect((await runReplyOpenTimes(A, at(MON, '12:00'), 2, 5)).measured).toBe(1);
    expect(await cursor()).toEqual(at(MON, '12:00'));
    expect((await stored(A)).map((r) => r.open_secs)).toEqual([1200, 600, 1200, 1800]);
    // An earlier run that ends late never moves the cursor back.
    await runReplyOpenTimes(A, at(MON, '11:30'));
    expect(await cursor()).toEqual(at(MON, '12:00'));
  });

  it('closes on a workspace holiday (v3.0-c)', async () => {
    vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
    await q("INSERT INTO workspace_holidays(account_id,name,holiday_date,yearly) VALUES($1,'Holiday',$2,false)", [B, localDate(MON)]);
    await saveReplyTimeDefault(adminB, 'open', at(THU, '12:00'));
    expect((await runReplyOpenTimes(B, at(TUE, '10:00'))).measured).toBe(1);
    expect((await stored(B)).map((r) => r.open_secs)).toEqual([1200]);
  });

  it('gives the reports a second median, and leaves every clock figure as it is', async () => {
    const range = parseRange({ from: localDate(THU), to: localDate(MON) }, 'Asia/Kolkata');
    const read = () => withTenant(admin, async (tx) => ({
      stats: (await conversationStats(tx, A, range)).firstResponse,
      channels: await groupedMetrics(tx, A, range, 'channel'),
      days: await agentDayRows(tx, A, range),
    }));
    const on = await read();
    expect(on.stats).toMatchObject({ count: 4, openCount: 4, openMedianSeconds: 1200 });
    expect(on.channels.find((r) => r.frtCount > 0)).toMatchObject({ frtCount: 4, frtOpenCount: 4, frtOpenMedian: 1200 });
    expect(on.days.find((r) => r.day === localDate(FRI) && r.userId === agentA)).toMatchObject({ medianFirstResponseOpenSeconds: 1200, medianFirstResponseSeconds: 228_000 });
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', '');
    const off = await read();
    expect(off.stats).toEqual({ ...on.stats, openCount: 0, openMedianSeconds: null, openP90Seconds: null });
    expect(off.channels).toEqual(on.channels.map((r) => ({ ...r, frtOpenMedian: null, frtOpenP90: null, frtOpenCount: 0 })));
    expect(off.days).toEqual(on.days.map((r) => ({ ...r, medianFirstResponseOpenSeconds: null })));
  });

  describe('agrees with the reports on every wait (workspace C)', () => {
    const C = randomUUID(), ownerC = randomUUID();
    const adminC = { accountId: C, userId: ownerC, role: 'owner' as const };
    const nowC = at(MON, '12:00');
    const cursorC = async () => (await q('SELECT materialised_to AS at FROM analytics_reply_time_settings WHERE account_id=$1', [C])).rows[0].at as Date;
    const report = (days: number, end = MON) => withTenant(adminC, async (tx) =>
      (await conversationStats(tx, C, parseRange({ from: localDate(end - days + 1), to: localDate(end) }, 'Asia/Kolkata'))).firstResponse);
    beforeAll(async () => {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$1::text || '@example.invalid','Replies','test-only-hash')", [ownerC]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Replies C',$2)", [C, ownerC]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [C, ownerC]);
      await hours(C, office);
      await saveReplyTimeDefault(adminC, 'open', at(MON - 60, '00:00'));
      await q('UPDATE analytics_reply_time_settings SET materialised_to=$2 WHERE account_id=$1', [C, at(MON - 1, '12:00')]);
    });
    afterAll(async () => {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [C]);
      await q('DELETE FROM audit_logs WHERE account_id=$1', [C]);
      await q('DELETE FROM accounts WHERE id=$1', [C]);
      await q('DELETE FROM auth_users WHERE id=$1', [ownerC]);
    });

    it('measures a customer who came back after an unanswered message, for short and long ranges', async () => {
      const id = await chat(C, ownerC, at(MON - 50, '10:00'), null);
      await say(C, id, 'customer', at(MON - 20, '10:00'));
      await say(C, id, 'customer', at(MON - 19, '10:00')); // the same wait: less than 7 days later
      await say(C, id, 'customer', at(MON, '10:00'));
      await say(C, id, 'agent', at(MON, '10:30'), ownerC);
      expect((await runReplyOpenTimes(C, nowC)).measured).toBe(3);
      expect((await rowsOf(id)).map((r) => r.wait_at)).toEqual([at(MON - 50, '10:00'), at(MON - 20, '10:00'), at(MON, '10:00')]);
      for (const days of [1, 7, 30, 60]) {
        const stats = await report(days);
        expect({ days, count: stats.count, open: stats.openCount }).toEqual({ days, count: 1, open: 1 });
      }
      expect((await report(7)).openMedianSeconds).toBe(1800);
      expect((await runReplyOpenTimes(C, nowC)).measured).toBe(0);
    });

    it('survives two waits that start in the same second, and moves on', async () => {
      const second = at(MON, '11:00');
      const id = await chat(C, ownerC, second, second);
      await say(C, id, 'customer', second);
      await say(C, id, 'agent', at(MON, '11:20'), ownerC);
      const later = at(MON, '12:30');
      expect((await runReplyOpenTimes(C, later)).measured).toBe(1);
      expect(await rowsOf(id)).toEqual([{ wait_at: second, reply_at: at(MON, '11:20'), open_secs: 1200 }]);
      expect(await cursorC()).toEqual(later);
      expect((await runReplyOpenTimes(C, later)).measured).toBe(0); // the other one is not found again
    });

    it('measures a reply stored an hour late, and the next reply when a measured one fails', async () => {
      const id = await chat(C, ownerC, at(MON, '11:00'), null);
      await runReplyOpenTimes(C, at(MON, '13:00'));
      expect(await rowsOf(id)).toEqual([]);
      const late = (await say(C, id, 'agent', at(MON, '11:30'), ownerC)).rows[0].id;
      await say(C, id, 'agent', at(MON, '11:45'), ownerC);
      expect((await runReplyOpenTimes(C, at(MON, '13:15'))).measured).toBe(1);
      expect((await rowsOf(id)).map((r) => r.open_secs)).toEqual([1800]);
      await q("UPDATE messages SET status='failed' WHERE id=$1", [late]);
      expect((await runReplyOpenTimes(C, at(MON, '13:30'))).measured).toBe(1);
      expect((await rowsOf(id)).map((r) => r.open_secs)).toEqual([2700]);
      const stats = await report(7);
      expect(stats.openCount).toBe(3);
    });

    it('catches up a cursor left behind for weeks one day per transaction, and loses no wait', async () => {
      const id = await chat(C, ownerC, at(MON - 35, '10:00'), at(MON - 35, '10:30'));
      const last = await chat(C, ownerC, at(MON, '12:40'), at(MON, '12:50'));
      await q('UPDATE analytics_reply_time_settings SET materialised_to=$2 WHERE account_id=$1', [C, at(MON - 38, '12:00')]);
      const now = at(MON, '14:00');
      expect((await runReplyOpenTimes(C, now, 500, 1)).measured).toBe(0);
      expect(await cursorC()).toEqual(at(MON - 37, '12:00'));
      expect((await runReplyOpenTimes(C, now)).measured).toBe(1);
      expect(await cursorC()).toEqual(at(MON - 17, '12:00'));
      expect((await runReplyOpenTimes(C, now)).measured).toBe(1);
      expect(await cursorC()).toEqual(now);
      expect([...await rowsOf(id), ...await rowsOf(last)].map((r) => r.open_secs)).toEqual([1800, 600]);
    });
  });

  it('deletes rows after 400 days', async () => {
    await q(`INSERT INTO first_reply_open_times(account_id,conversation_id,wait_at,reply_at,open_secs) VALUES
      ($1,$2,now() - interval '401 days',now() - interval '401 days',0),($1,$2,now() - interval '399 days',now() - interval '399 days',7)`, [A, main]);
    expect((await runReplyOpenTimes(A, at(MON, '12:00'))).deleted).toBe(1);
    expect((await stored(A)).map((r) => r.open_secs)).toContain(7);
  });

  it('keeps the seconds to the worker and to their own workspace', async () => {
    const count = (ctx: TenantContext) => withTenant(ctx, (tx) => tx.$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM first_reply_open_times`);
    expect(new Set((await count(agent)).map((r) => r.account_id))).toEqual(new Set([A]));
    expect(new Set((await count(adminB)).map((r) => r.account_id))).toEqual(new Set([B]));
    await expect(withTenant(admin, (tx) => tx.$executeRaw`INSERT INTO first_reply_open_times(account_id,conversation_id,wait_at,reply_at,open_secs)
      VALUES(${A}::uuid,${main}::uuid,now(),now(),1)`)).rejects.toThrow();
    await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE first_reply_open_times SET open_secs=0`)).rejects.toThrow();
    await expect(withTenant(admin, (tx) => tx.$executeRaw`DELETE FROM first_reply_open_times`)).rejects.toThrow();
    await expect(asWorker(B, (tx) => tx.$executeRaw`INSERT INTO first_reply_open_times(account_id,conversation_id,wait_at,reply_at,open_secs)
      VALUES(${A}::uuid,${main}::uuid,now(),now(),1)`)).rejects.toThrow();
  });

  it('queues one job per measuring workspace and slot', async () => {
    resetReplyOpenTimesScheduleForTests();
    const now = Date.now();
    await scheduleReplyOpenTimes(now, true);
    await scheduleReplyOpenTimes(now, true);
    const jobs = await q("SELECT tenant_id::text AS tenant FROM jobs WHERE type='analytics.reply_open_times' AND tenant_id = ANY($1::uuid[])", [[A, B]]);
    expect(jobs.rows.map((r) => r.tenant).sort()).toEqual([A, B].sort());
  });
});
