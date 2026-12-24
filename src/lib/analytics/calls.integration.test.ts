// Call reports (v2.0-f) on PostgreSQL: the metric maths on a hand-built set of calls, missed calls
// returned within an hour, time-zone buckets, the number filter, tenancy and RLS, number-limited
// members, the previous period, the report rows through the worker role, and that this batch granted
// the app role nothing new on whatsapp_calls.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { callReport, callSummaryRows, callTotals, type CallFilters, type CallReport } from './calls';
import { previousRange } from './http';
import { parseRange, type AnalyticsRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const owner = randomUUID(), admin = randomUUID(), granted = randomUUID(), noGrants = randomUUID(), unscoped = randomUUID(),
  viewer = randomUUID(), ownerB = randomUUID();
const users = [owner, admin, granted, noGrants, unscoped, viewer, ownerB];
const [n1, n2, nB] = [randomUUID(), randomUUID(), randomUUID()];
const [k1, k2, k3, kB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const seed = `${Date.now()}`.slice(-8);
const NOW = new Date('2026-12-15T00:00:00Z');
const range = (from: string, to: string, tz = 'UTC', bucket?: 'day' | 'week') => parseRange({ from, to, bucket }, tz, NOW);
const OCTOBER = range('2026-10-01', '2026-10-31');
const NOVEMBER = range('2026-11-01', '2026-11-30');
let db: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

const at = (iso: string, seconds: number) => new Date(new Date(iso).getTime() + seconds * 1000).toISOString();
async function call(account: string, number: string, direction: 'inbound' | 'outbound', status: string, started: string, o: {
  accept?: number; end?: number; duration?: number; contact?: string | null; answeredBy?: string; endedBy?: 'webhook' | 'sweep';
} = {}) {
  serial += 1;
  await q(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,answered_by,started_at,
      accepted_at,ended_at,duration_seconds,ended_by,last_event_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$8)`, [account, number, `wacid.calls-${seed}-${serial}`, direction, status,
    o.contact ?? null, o.answeredBy ?? null, started, o.accept === undefined ? null : at(started, o.accept),
    o.end === undefined ? null : at(started, o.end), o.duration ?? null, o.endedBy ?? null]);
}

const report = (userId: string, role: AccountRole, r: AnalyticsRange, filters: CallFilters = {}, accountId = A): Promise<CallReport> =>
  withTenant({ accountId: A, userId, role }, (tx) => callReport(tx, accountId, r, previousRange(r), filters));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('call reports on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Calls', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Calls A',$2),($3,'Calls B',$4)", [A, owner, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),
      ($1,$6,'agent'),($1,$7,'viewer'),($8,$9,'owner')`, [A, owner, admin, granted, noGrants, unscoped, viewer, B, ownerB]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default,display_name) VALUES
      ($1,$4,$5,$6,'unused','disconnected',true,'Front desk'),($2,$4,$5,$7,'unused','disconnected',false,NULL),
      ($3,$8,$9,$10,'unused','disconnected',true,'B desk')`, [n1, n2, nB, A, owner, `81${seed}`, `82${seed}`, B, ownerB, `83${seed}`]);
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$5,$6,'K1','9181'||$7),($2,$5,$6,'K2','9182'||$7),
      ($3,$5,$6,'K3','9183'||$7),($4,$8,$9,'KB','9184'||$7)`, [k1, k2, k3, kB, A, owner, seed, B, ownerB]);
    // Limited members: `granted` sees number 1 only, `noGrants` is scoped with no numbers, `viewer` sees number 2 only.
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2),($1,$3),($1,$4)', [A, granted, noGrants, viewer]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3),($1,$4,$5)', [A, granted, n1, viewer, n2]);

    // (a) October, number 1: one call of every kind.
    const d1 = '2026-10-10T10:00:00Z', d2 = '2026-10-12T10:00:00Z';
    await call(A, n1, 'inbound', 'ringing', d1);
    await call(A, n1, 'inbound', 'accepted', d1, { accept: 5 });
    await call(A, n1, 'inbound', 'completed', d1, { accept: 10, end: 130, duration: 120, answeredBy: admin, endedBy: 'webhook' });
    await call(A, n1, 'inbound', 'completed', d1, { accept: 20, end: 80, answeredBy: granted, endedBy: 'webhook' }); // NULL duration: 60 s
    await call(A, n1, 'inbound', 'failed', d1, { accept: 4, end: 34, endedBy: 'webhook' }); // dropped after answering: 30 s
    await call(A, n1, 'inbound', 'unknown', d1);
    await call(A, n1, 'inbound', 'missed', d2, { end: 30, contact: k1, endedBy: 'webhook' });
    await call(A, n1, 'inbound', 'missed', d2, { end: 90, contact: k2, endedBy: 'sweep' });
    await call(A, n1, 'inbound', 'rejected', d2, { end: 3, contact: k3, endedBy: 'webhook' });
    await call(A, n1, 'outbound', 'completed', d2, { accept: 6, end: 51, duration: 45, contact: k3, endedBy: 'webhook' });
    await call(A, n1, 'outbound', 'failed', d2, { end: 20, contact: k3, endedBy: 'webhook' });
    // (c) One call on number 2 at 19:00 UTC on Saturday 31 October: 00:30 on Sunday 1 November in Kolkata.
    await call(A, n2, 'inbound', 'rejected', '2026-10-31T19:00:00Z', { end: 2, endedBy: 'webhook' });
    // (e) Workspace B in October.
    await call(B, nB, 'inbound', 'completed', d1, { accept: 3, end: 63, duration: 60, contact: kB, endedBy: 'webhook' });

    // (b) November: missed calls and their call backs.
    await call(A, n1, 'inbound', 'missed', '2026-11-10T10:00:00Z', { end: 30, contact: k1, endedBy: 'webhook' });
    await call(A, n1, 'outbound', 'failed', at('2026-11-10T10:00:30Z', 59 * 60), { contact: k1, endedBy: 'webhook' }); // 59 min later: returned
    await call(A, n1, 'inbound', 'missed', '2026-11-11T10:00:00Z', { end: 30, contact: k2, endedBy: 'webhook' });
    await call(A, n1, 'outbound', 'failed', at('2026-11-11T10:00:30Z', 61 * 60), { contact: k2, endedBy: 'webhook' }); // 61 min: too late
    await call(A, n1, 'inbound', 'missed', '2026-11-12T10:00:00Z', { end: 30, contact: k3, endedBy: 'webhook' });
    await call(A, n2, 'outbound', 'failed', at('2026-11-12T10:00:30Z', 10 * 60), { contact: k3, endedBy: 'webhook' }); // another number
    // Dials Meta never placed (v2.0-c): one unclear, one refused.
    const dial = `INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,error_code,started_at,last_event_at)
      SELECT x,$1,$2,'pending/'||x::text,'outbound',$3,$4,$5,$6,$6 FROM gen_random_uuid() x`;
    await q(dial, [A, n1, 'unknown', k3, null, at('2026-11-12T10:00:30Z', 5 * 60)]);
    await q(dial, [A, n1, 'failed', k3, 138006, at('2026-11-12T10:00:30Z', 6 * 60)]);
    await call(A, n1, 'inbound', 'missed', '2026-11-13T10:00:00Z', { end: 30, contact: k1, endedBy: 'sweep' });
    await call(A, n1, 'outbound', 'failed', at('2026-11-13T10:00:30Z', 10 * 60), { contact: k2, endedBy: 'webhook' }); // another contact
    await call(A, n1, 'inbound', 'missed', '2026-11-14T10:00:00Z', { end: 30, contact: null, endedBy: 'webhook' });
    await call(A, n1, 'outbound', 'failed', at('2026-11-14T10:00:30Z', 5 * 60), { contact: null, endedBy: 'webhook' }); // no contact to match
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('(a) counts, answer rate, talk time and time to answer exactly', async () => {
    const r = await report(owner, 'owner', OCTOBER, { whatsappConfigId: n1 });
    expect(r.totals).toEqual({
      incoming: 9, answered: 4, missed: 2, rejected: 1, outgoing: 2, outgoingAnswered: 1, answerRate: 4 / 7,
      talkSeconds: 255, avgTalkSeconds: 64, ringAvgSeconds: 10, ringMedianSeconds: 8, missedReturned: 0,
    });
    expect(r.series.find((p) => p.key === '2026-10-10')).toEqual({ key: '2026-10-10', incoming: 6, answered: 4, missed: 0, outgoing: 0 });
    expect(r.series.find((p) => p.key === '2026-10-12')).toEqual({ key: '2026-10-12', incoming: 3, answered: 0, missed: 2, outgoing: 2 });
    expect(r.series).toHaveLength(31);
    expect(r.byHour.incoming[10]).toBe(9);
    expect(r.byHour.missed[10]).toBe(2);
    expect(r.numbers).toEqual([{ id: n1, label: 'Front desk', incoming: 9, answered: 4, missed: 2, rejected: 1, outgoing: 2, talkSeconds: 255, answerRate: 4 / 7 }]);
    // Answered calls of both directions per teammate; calls without one form one row.
    const agents = Object.fromEntries(r.agents.map((a) => [a.userId ?? 'none', a]));
    expect(agents[admin]).toMatchObject({ answered: 1, talkSeconds: 120, avgTalkSeconds: 120 });
    expect(agents[granted]).toMatchObject({ answered: 1, talkSeconds: 60, avgTalkSeconds: 60 });
    expect(agents.none).toMatchObject({ userId: null, answered: 3, talkSeconds: 75, avgTalkSeconds: 38 });
    expect(r.agents[0].userId).toBeNull();
  });

  it('(b) returns a missed call only by a call back to the same contact from the same number within 60 minutes', async () => {
    const t = await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => callTotals(tx, A, NOVEMBER));
    expect(t.missed).toBe(5);
    expect(t.missedReturned).toBe(1);
    expect(t.answerRate).toBe(0);
  });

  it('(c) buckets by the workspace time zone', async () => {
    const kolkataOct = range('2026-10-01', '2026-10-31', 'Asia/Kolkata');
    expect((await report(owner, 'owner', kolkataOct, { whatsappConfigId: n2 })).totals.incoming).toBe(0);
    const kolkata = await report(owner, 'owner', range('2026-11-01', '2026-11-01', 'Asia/Kolkata'), { whatsappConfigId: n2 });
    expect(kolkata.totals.incoming).toBe(1);
    expect(kolkata.series).toEqual([{ key: '2026-11-01', incoming: 1, answered: 0, missed: 0, outgoing: 0 }]);
    expect(kolkata.byHour.incoming[0]).toBe(1);
    expect(kolkata.byWeekday.incoming).toEqual([0, 0, 0, 0, 0, 0, 1]);
    const utc = await report(owner, 'owner', OCTOBER, { whatsappConfigId: n2 });
    expect(utc.series.find((p) => p.incoming > 0)?.key).toBe('2026-10-31');
    expect(utc.byHour.incoming[19]).toBe(1);
    expect(utc.byWeekday.incoming).toEqual([0, 0, 0, 0, 0, 1, 0]);
    const weeks = await report(owner, 'owner', range('2026-10-01', '2026-10-31', 'UTC', 'week'));
    expect(weeks.series.map((p) => new Date(`${p.key}T00:00:00Z`).getUTCDay())).toEqual(weeks.series.map(() => 1));
    expect(weeks.series.find((p) => p.key === '2026-10-05')?.incoming).toBe(6);
    expect(weeks.series.find((p) => p.key === '2026-10-26')?.incoming).toBe(1);
  });

  it('(d) filters by number', async () => {
    expect((await report(owner, 'owner', OCTOBER)).totals.incoming).toBe(10);
    expect((await report(owner, 'owner', OCTOBER, { whatsappConfigId: n1 })).totals.incoming).toBe(9);
    const two = await report(owner, 'owner', OCTOBER, { whatsappConfigId: n2 });
    expect(two.totals).toMatchObject({ incoming: 1, rejected: 1, answered: 0 });
    expect(two.numbers.map((n) => n.id)).toEqual([n2]);
    expect(two.numbers[0].label).toBeNull();
  });

  it('(e) never shows another workspace’s calls (filters and RLS)', async () => {
    const all = await report(owner, 'owner', OCTOBER);
    expect(all.numbers.map((n) => n.id).sort()).toEqual([n1, n2].sort());
    expect(all.totals.talkSeconds).toBe(255);
    const other = await report(owner, 'owner', OCTOBER, {}, B);
    expect(other.totals).toMatchObject({ incoming: 0, outgoing: 0, talkSeconds: 0, answerRate: null });
    expect(other.numbers).toEqual([]);
    expect(await withTenant({ accountId: A, userId: owner, role: 'owner' },
      (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM whatsapp_calls WHERE account_id=${B}::uuid`)).toEqual([]);
  });

  it('(f) shows number-limited members only their numbers', async () => {
    const limited = await report(granted, 'agent', OCTOBER);
    // The weekday by hour grid adds up to the hour and weekday figures, without the number not granted.
    for (const r of [limited, await report(owner, 'owner', OCTOBER)]) {
      for (const key of ['incoming', 'missed'] as const) {
        expect(Array.from({ length: 24 }, (_, h) => r.byWeekHour[key].reduce((s, day) => s + day[h], 0))).toEqual(r.byHour[key]);
        expect(r.byWeekHour[key].map((day) => day.reduce((s, n) => s + n, 0))).toEqual(r.byWeekday[key]);
      }
    }
    expect(limited.byWeekHour.incoming.flat().reduce((s, n) => s + n, 0)).toBe(9);
    expect(limited.totals.incoming).toBe(9);
    expect(limited.numbers.map((n) => n.id)).toEqual([n1]);
    expect(limited.agents.reduce((s, a) => s + a.answered, 0)).toBe(5);
    const none = await report(noGrants, 'agent', OCTOBER);
    expect(none.totals).toMatchObject({ incoming: 0, outgoing: 0 });
    expect(none.numbers).toEqual([]);
    expect(none.agents).toEqual([]);
    expect((await report(unscoped, 'agent', OCTOBER)).totals.incoming).toBe(10);
    expect((await report(admin, 'admin', OCTOBER)).totals.incoming).toBe(10);
    const asViewer = await report(viewer, 'viewer', OCTOBER);
    expect(asViewer.totals.incoming).toBe(1);
    expect(asViewer.numbers.map((n) => n.id)).toEqual([n2]);
  });

  it('(g) compares with the previous period', async () => {
    const r = await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => callReport(tx, A, NOVEMBER, OCTOBER));
    const direct = await withTenant({ accountId: A, userId: owner, role: 'owner' }, (tx) => callTotals(tx, A, OCTOBER));
    expect(r.previous).toEqual(direct);
    expect(r.previous.incoming).toBe(10);
    expect(r.totals.missed).toBe(5);
  });

  it('(h) builds one report row per local day and number through the worker role, ordered, and nothing from B', async () => {
    const rows = await withTenant({ accountId: A, role: 'owner' }, (tx) => callSummaryRows(tx, A, OCTOBER, 1000), getWorkerPrisma());
    expect(rows.map((r) => [r.day, r.numberId])).toEqual([['2026-10-10', n1], ['2026-10-12', n1], ['2026-10-31', n2]]);
    const n1Rows = rows.filter((r) => r.numberId === n1);
    const sum = (key: keyof (typeof rows)[number]) => n1Rows.reduce((s, r) => s + Number(r[key]), 0);
    expect([sum('incoming'), sum('answered'), sum('missed'), sum('rejected'), sum('outgoing'), sum('outgoingAnswered'), sum('talkSeconds')])
      .toEqual([9, 4, 2, 1, 2, 1, 255]);
    expect(rows[0]).toMatchObject({ number: 'Front desk', avgTalkSeconds: 70, avgRingSeconds: 10, missedReturned: 0 });
    expect(rows[1]).toMatchObject({ avgTalkSeconds: 45, avgRingSeconds: null });
    expect(rows.some((r) => r.numberId === nB)).toBe(false);
    const nov = await withTenant({ accountId: A, role: 'owner' }, (tx) => callSummaryRows(tx, A, NOVEMBER, 1000), getWorkerPrisma());
    expect(nov.reduce((s, r) => s + r.missedReturned, 0)).toBe(1);
    expect((await withTenant({ accountId: A, role: 'owner' }, (tx) => callSummaryRows(tx, A, OCTOBER, 2), getWorkerPrisma()))).toHaveLength(2);
  });

  it('(g2) leaves out only the teammate breakdown when asked to', async () => {
    const asOwner = { accountId: A, userId: owner, role: 'owner' as const };
    const full = await withTenant(asOwner, (tx) => callReport(tx, A, OCTOBER, previousRange(OCTOBER)));
    const locked = await withTenant(asOwner, (tx) => callReport(tx, A, OCTOBER, previousRange(OCTOBER), {}, { agents: false }));
    expect(full.agents.length).toBeGreaterThan(0);
    expect(locked).toEqual({ ...full, agents: [] });
  });

  it('(i) still cannot read a session description as the app role', async () => {
    await expect(withTenant({ accountId: A, userId: owner, role: 'owner' },
      (tx) => tx.$queryRaw`SELECT sdp_offer FROM whatsapp_calls LIMIT 1`)).rejects.toThrow(/permission denied/);
  });
});
