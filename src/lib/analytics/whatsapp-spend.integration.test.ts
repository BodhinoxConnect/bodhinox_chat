// WhatsApp spend on PostgreSQL (backlog 321): what the daily sync stores from a stand-in for Meta, with the worker role, and what the
// report reads back with the app role. The stand-in answers like Meta: for the whole WhatsApp account, by the dimensions asked for, in days
// of the account's own zone, whole or cut at the edges of the question. Meta itself is never called.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { usagePeriod } from '@/lib/billing/usage';
import { loadUsageAlertSettings, runSpendAlert } from '@/lib/billing/usage-alert-settings';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { encrypt } from '@/lib/whatsapp/encryption';
import { runMessageCostSync } from '@/lib/whatsapp/message-cost-sync';
import { MAX_TRIES, PAGES_PER_RUN, syncSpendHistory } from '@/lib/whatsapp/spend-sync';
import { messageCostSummary, ownRateEstimate } from './message-costs';
import { addDays, parseRange } from './range';
import { lastEndedDay, lastSettledDay } from './spend-config';
import { spendDetail, spendReport, type SpendFigures, type SpendReport } from './whatsapp-spend';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const BASE = 'https://graph.test/v27.0';
const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.now();
const today = new Date(NOW).toISOString().slice(0, 10);
const ago = (days: number) => addDays(today, -days);
/** Today, and before 10:00 UTC yesterday too: these days still go on somewhere, so they are never complete, and not read without a message. */
const OPEN = [ago(1), today].filter((day) => day > lastEndedDay(NOW));
/** Nothing is missing, or this many days; the last days are always still open. */
const gaps = (waiting = 0, never = 0) => ({ waiting, never, open: true });
const users: string[] = [], accounts: string[] = [];
let db: pg.Client;
let serial = Number(`${NOW}`.slice(-9));
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const nextDigits = () => String(serial++);

interface Sent { waba: string; phone: string; day: string; country?: string; category?: string; type?: string; volume: number; cost?: number | null }
const meta = {
  sent: [] as Sent[],
  currency: {} as Record<string, string>,
  /** The account's zone, in hours from UTC. */
  offset: 5.5,
  /** A day at the edge of the question comes back whole, or only its part inside. */
  edge: 'whole' as 'whole' | 'cut',
  /** Refuses a question whose URL has this text. */
  refuse: null as string | null,
  /** Refuses a question about this day. */
  refuseDay: null as string | null,
  /** Questions with this text never end: every page names a next one. */
  endless: null as string | null,
  asked: [] as string[],
  /** The field that carries the number. */
  phoneField: 'phone_number',
  /** Messages today grows by with every question. */
  growth: 0,
  /** Answers for these accounts without the figures' field, or with it and nothing inside. */
  silent: [] as string[],
  empty: [] as string[],
};

function answer(url: string): Response {
  meta.asked.push(url);
  const has = (day: string) => { const noon = Date.parse(`${day}T12:00:00Z`) / 1000; return Number(/\.start\((\d+)\)/.exec(url)![1]) < noon && Number(/\.end\((\d+)\)/.exec(url)![1]) > noon; };
  if ((meta.refuse && url.includes(meta.refuse)) || (meta.refuseDay && has(meta.refuseDay))) return Response.json({ error: { message: 'secret detail' } }, { status: 400 });
  const waba = new URL(url).pathname.split('/')[2];
  if (meta.silent.includes(waba)) return Response.json({ currency: 'INR', id: waba });
  if (meta.empty.includes(waba)) return Response.json({ currency: 'INR', pricing_analytics: { data: [] } });
  const start = Number(/\.start\((\d+)\)/.exec(url)![1]) * 1000, end = Number(/\.end\((\d+)\)/.exec(url)![1]) * 1000;
  const dims = /\.dimensions\(([A-Z_,]+)\)/.exec(url)![1].split(',');
  const points = new Map<string, Record<string, unknown> & { volume: number; cost?: number }>();
  for (const sent of meta.sent.filter((row) => row.waba === waba)) {
    const s = sent.day === today && meta.growth ? { ...sent, volume: sent.volume + meta.growth * meta.asked.length, cost: null } : sent;
    const from = Date.parse(`${s.day}T00:00:00Z`) - meta.offset * HOUR, to = from + DAY;
    if (to <= start || from >= end) continue;
    const a = meta.edge === 'cut' ? Math.max(from, start) : from, b = meta.edge === 'cut' ? Math.min(to, end) : to;
    // A cut day holds only a part of its messages; a today that is not over yet holds all there are.
    const part = b < to && to > NOW ? 1 : (b - a) / DAY;
    const point = { start: a / 1000, end: b / 1000, pricing_category: (s.category ?? 'marketing').toUpperCase(), pricing_type: (s.type ?? 'regular').toUpperCase(),
      ...(dims.includes('COUNTRY') ? { country: s.country ?? 'IN' } : {}), ...(dims.includes('PHONE') ? { [meta.phoneField]: s.phone } : {}) };
    const key = JSON.stringify(point);
    const cost = s.cost === undefined ? s.volume : s.cost;
    const known = points.get(key);
    if (known) { known.volume += Math.round(s.volume * part); if (cost !== null) known.cost = (known.cost ?? 0) + cost * part; }
    else points.set(key, { ...point, volume: Math.round(s.volume * part), ...(cost === null ? {} : { cost: cost * part }) });
  }
  const page = { data: [{ data_points: [...points.values()] }], ...(meta.endless && url.includes(meta.endless) ? { paging: { next: `${BASE}/next/${meta.endless}` } } : {}) };
  return Response.json({ currency: meta.currency[waba] ?? 'INR', pricing_analytics: page });
}

async function workspace(name: string) {
  const id = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
  accounts.push(id); users.push(owner, admin, agent);
  await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Spend', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent]]);
  await q('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [id, name, owner]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent')", [id, owner, admin, agent]);
  return { id, owner, admin, agent };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

async function number(ws: Workspace, waba: string, phone: string, extra: { phoneId?: string; name?: string; status?: string; connectedAt?: string; addedAt?: string; split?: boolean } = {}) {
  const phoneId = extra.phoneId ?? nextDigits();
  // A trigger keeps new connections of one WhatsApp account in one workspace; accounts split before it stay split. Only such a state skips it.
  if (extra.split) await q("SET session_replication_role = 'replica'");
  const { rows: [row] } = await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_phone_number,display_name,connected_at,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::timestamptz,now())) RETURNING id::text`,
  [ws.id, ws.owner, phoneId, waba, extra.status === 'disconnected' ? '' : encrypt('token'), extra.status ?? 'connected', phone, extra.name ?? null, extra.connectedAt ?? null, extra.addedAt ?? extra.connectedAt ?? null]);
  if (extra.split) await q("SET session_replication_role = 'origin'");
  return { id: row.id as string, phoneId };
}

/** The audit row a removal writes (src/lib/whatsapp/number-admin.ts). */
const removed = (ws: Workspace, id: string, at: string) =>
  q("INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata,created_at) VALUES($1,$2,'whatsapp_number.disconnected',$3,'{}',$4)", [ws.id, ws.owner, id, at]);

const LAST_30 = () => parseRange({ preset: '30d' }, 'UTC');
const YEAR = () => parseRange({ preset: 'custom', from: ago(365), to: today }, 'UTC');
const as = <T>(ws: Workspace, role: 'owner' | 'admin' | 'agent', work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: ws.id, userId: ws[role], role }, work);
const report = (ws: Workspace, range = LAST_30(), role: 'owner' | 'admin' | 'agent' = 'owner') => as(ws, role, (tx) => spendReport(tx, ws.id, range, role));
const sync = async (ws: Workspace, now = NOW) => {
  const recent = await runMessageCostSync(ws.id, { now, apiBase: BASE });
  return { recent, history: await syncSpendHistory(ws.id, { now, apiBase: BASE }) };
};
/** Open days without a read row: nothing is missing yet. */
const QUIET = Array.from({ length: 4 }, (_, i) => ago(i)).filter((day) => day > lastSettledDay(NOW)).length;
const missing = (r: SpendReport) => (r.gaps?.waiting ?? 0) + (r.gaps?.never ?? 0);
const add = (rows: SpendFigures[]) => rows.reduce((n, r) => ({ billable: n.billable + r.billable, free: n.free + r.free, cost: Math.round((n.cost + (r.cost ?? 0)) * 1e6) / 1e6 }), { billable: 0, free: 0, cost: 0 });
const expectFits = (r: SpendReport) => {
  for (const rows of [r.months, r.countries, r.categories, r.numbers]) expect(add(rows)).toEqual(add(r.totals));
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp spend on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    process.env.WHATSAPP_ENCRYPTION_KEY ??= 'a'.repeat(64);
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const [prisma, role] of [[getPrisma(), 'bodhinox_app'], [getWorkerPrisma(), 'bodhinox_worker']] as const) {
      const [row] = await prisma.$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
      if (row.role !== role) throw new Error('Requires constrained test credentials');
    }
  });
  beforeEach(() => {
    Object.assign(meta, { sent: [], currency: {}, offset: 5.5, edge: 'whole', refuse: null, refuseDay: null, endless: null, asked: [], phoneField: 'phone_number', growth: 0, silent: [], empty: [] });
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('/next/') ? Response.json({ data: [], paging: { next: url } }) : answer(url))));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it.each(['whole', 'cut'] as const)('counts every day once when Meta answers a day at the edge %s, in a half-hour zone', async (edge) => {
    const ws = await workspace(`Edge ${edge}`), waba = nextDigits();
    const n = await number(ws, waba, '911000000001', { name: 'Shop' });
    meta.edge = edge;
    for (let d = 0; d <= 34; d++) meta.sent.push({ waba, phone: '911000000001', day: ago(d), volume: 10, cost: 7 });
    await sync(ws);
    await sync(ws); // a second run changes nothing
    const r = await report(ws);
    expect(r.totals).toEqual([{ currency: 'INR', billable: 300, free: 0, cost: 210, unpriced: 0 }]);
    expect(r.numbers).toEqual([{ currency: 'INR', billable: 300, free: 0, cost: 210, unpriced: 0, id: n.id, label: 'Shop' }]);
    expectFits(r);
    const days = await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'countries'));
    expect(days.map((x) => x.day)).toEqual(Array.from({ length: 30 }, (_, i) => ago(i)));
    expect(new Set(days.map((x) => x.cost))).toEqual(new Set([7]));
    expect(r.incompleteDays).toEqual([]);
    expect(r.gaps).toEqual(gaps());
  });

  it('keeps the rows per number out of the three places that add up the figures by country', async () => {
    const ws = await workspace('Present readers'), waba = nextDigits();
    await number(ws, waba, '911000000002');
    for (let d = 1; d <= 5; d++) meta.sent.push({ waba, phone: '911000000002', day: ago(d), volume: 100, cost: 80 });
    const present = () => as(ws, 'admin', async (tx) => ({
      card: await messageCostSummary(tx, ws.id, LAST_30()), wizard: await ownRateEstimate(tx, ws.id, 'marketing', { IN: 10 }) }));
    const alert = async () => (await loadUsageAlertSettings({ accountId: ws.id, userId: ws.admin, role: 'admin' })).spend;
    // As it is today: the switch off.
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    await runMessageCostSync(ws.id, { now: NOW, apiBase: BASE });
    const before = await present(), alertBefore = await alert();
    expect(before.card.totals).toEqual([{ currency: 'INR', billable: 500, cost: 400 }]);
    expect(before.wizard?.total).toBe(8);
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
    // Far enough back to read an old month too.
    meta.sent.push({ waba, phone: '911000000002', day: ago(200), volume: 9000, cost: 90000 });
    for (let i = 0; i < 8; i++) await sync(ws);
    expect((await q('SELECT count(*)::int AS n FROM whatsapp_number_costs WHERE account_id=$1', [ws.id])).rows[0].n).toBe(6);
    const after = await present();
    expect(after.card.totals).toEqual(before.card.totals);
    expect(after.card.categories).toEqual(before.card.categories);
    expect(after.wizard).toEqual(before.wizard);
    expect((await alert()).month_to_date).toBe(alertBefore.month_to_date);
    expect((await report(ws)).totals).toEqual([{ currency: 'INR', billable: 500, free: 0, cost: 400, unpriced: 0 }]);
  });

  it('shows what belongs to no number of the workspace on its own line, so the lines fit the total', async () => {
    const ws = await workspace('Without a number'), waba = nextDigits();
    const a = await number(ws, waba, '911000000003', { name: 'A' }), b = await number(ws, waba, '911000000004', { name: 'B' });
    meta.sent.push({ waba, phone: '911000000003', day: ago(2), country: 'IN', volume: 10, cost: 8 }, { waba, phone: '911000000004', day: ago(2), country: 'AE', volume: 5, cost: 6 },
      { waba, phone: '911999999999', day: ago(2), country: 'IN', volume: 3, cost: 2.5 }, { waba, phone: '911000000003', day: ago(3), category: 'service', type: 'free_customer_service', volume: 40, cost: 0 });
    await sync(ws);
    const r = await report(ws);
    expect(r.numbers.map((x) => [x.id, x.billable, x.free, x.cost])).toEqual([[a.id, 10, 40, 8], [b.id, 5, 0, 6], [null, 3, 0, 2.5]]);
    expect(r.countries.map((x) => [x.country, x.billable, x.cost])).toEqual([['IN', 13, 10.5], ['AE', 5, 6]]);
    expect(r.ownNumbersOnly).toBe(false);
    expectFits(r);
    const lines = await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'numbers'));
    expect(lines.map((x) => [x.day, x.key, x.volume, x.cost])).toEqual(expect.arrayContaining([[ago(2), null, 3, 2.5]]));
    expect(lines.reduce((sum, x) => sum + (x.cost ?? 0), 0)).toBe(16.5);
  });

  it('never reads a missing amount as zero and never adds two currencies', async () => {
    const ws = await workspace('Amounts'), inr = nextDigits(), usd = nextDigits();
    await number(ws, inr, '911000000005', { name: 'India' });
    await number(ws, usd, '15550000001', { name: 'US' });
    meta.currency = { [usd]: 'USD' };
    meta.sent.push({ waba: inr, phone: '911000000005', day: ago(1), volume: 10, cost: 8 }, { waba: inr, phone: '911000000005', day: ago(1), category: 'utility', volume: 4, cost: null },
      { waba: usd, phone: '15550000001', day: ago(1), country: 'US', volume: 2, cost: 0.05 });
    await sync(ws);
    // Both accounts have their newest days by number after the first run already.
    const r = await report(ws);
    expect(r.totals).toEqual([{ currency: 'INR', billable: 14, free: 0, cost: 8, unpriced: 4 }, { currency: 'USD', billable: 2, free: 0, cost: 0.05, unpriced: 0 }]);
    expect(r.categories.find((x) => x.category === 'utility')).toMatchObject({ billable: 4, cost: null, unpriced: 4 });
    expect(r.numbers.map((x) => [x.label, x.currency, x.cost, x.unpriced])).toEqual([['India', 'INR', 8, 4], ['US', 'USD', 0.05, 0]]);
    expect(r.noAmounts).toBe(false);
    // An account billed through a partner: messages, and no amount at all.
    const partner = await workspace('Partner'), waba = nextDigits();
    await number(partner, waba, '911000000006');
    meta.sent.push({ waba, phone: '911000000006', day: ago(1), volume: 9, cost: null });
    await sync(partner);
    expect(await report(partner)).toMatchObject({ noAmounts: true, totals: [{ billable: 9, cost: null, unpriced: 9 }], numbers: [{ billable: 9, cost: null }] });
  });

  it('marks the days of an answer that was cut off, also days without a row, and clears the mark with the next whole answer', async () => {
    const ws = await workspace('Cut off'), waba = nextDigits();
    await number(ws, waba, '911000000007');
    meta.sent.push({ waba, phone: '911000000007', day: ago(1), volume: 10, cost: 8 });
    // The newest week starts at tomorrow's question.
    meta.endless = `start(${Date.parse(`${addDays(today, -6)}T00:00:00Z`) / 1000})`;
    await sync(ws);
    const cut = await report(ws);
    // Of the days that are still open it is only said that they can change.
    expect(cut.incompleteDays).toEqual([5, 4, 3, 2].map(ago).filter((day) => day <= lastSettledDay(NOW)));
    expect(cut.gaps).toEqual(gaps());
    expect(cut.numbersIncompleteDays).toEqual(cut.incompleteDays);
    expect(cut.months.find((m) => m.month === ago(1).slice(0, 7))?.incomplete).toBe(true);
    expect((await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'countries'))).map((x) => x.complete)).toEqual([false]);
    meta.endless = null;
    await sync(ws);
    expect(await report(ws)).toMatchObject({ incompleteDays: [], numbersIncompleteDays: [], totals: [{ cost: 8 }] });
  });

  it('replaces a day Meta corrected instead of adding the new row to the old one', async () => {
    const ws = await workspace('Corrected'), waba = nextDigits();
    await number(ws, waba, '911000000008');
    const row: Sent = { waba, phone: '911000000008', day: ago(4), category: 'marketing', volume: 10, cost: 8 };
    meta.sent.push(row);
    await sync(ws);
    row.category = 'utility';
    await sync(ws);
    const r = await report(ws);
    expect(r.totals).toEqual([{ currency: 'INR', billable: 10, free: 0, cost: 8, unpriced: 0 }]);
    expect(r.categories.map((x) => x.category)).toEqual(['utility']);
    expectFits(r);
  });

  it('counts only the own numbers of a workspace, and keeps the days before', async () => {
    const waba = nextDigits(), one = await workspace('Shared one'), two = await workspace('Shared two');
    await number(one, waba, '911000000011', { name: 'One', connectedAt: `${ago(60)}T10:00:00Z` });
    for (let d = 1; d < 60; d++) meta.sent.push({ waba, phone: '911000000011', day: ago(d), volume: 10, cost: 10 });
    // A number that no workspace knows, before the second workspace came; and the second one's, after it.
    meta.sent.push({ waba, phone: '911999999999', day: ago(20), volume: 4, cost: 4 }, { waba, phone: '911999999999', day: ago(62), volume: 6, cost: 6 });
    for (let d = 1; d < 5; d++) meta.sent.push({ waba, phone: '911000000012', day: ago(d), country: 'AE', volume: 500, cost: 999 });
    // The first one was here before.
    await q(`INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency,synced_at)
      VALUES($1,$2,$3,'marketing','regular','IN',10,10,'INR',$4)`, [one.id, waba, ago(50), `${ago(40)}T10:00:00Z`]);
    await number(two, waba, '911000000012', { name: 'Two', split: true, connectedAt: `${ago(5)}T12:00:00Z` });
    for (let i = 0; i < 4; i++) { await sync(one); await sync(two); }
    const mine = await report(one), theirs = await report(two);
    // 30 days: 29 of its own number, and the whole of day 20, before anybody else was here.
    expect(mine.totals).toEqual([{ currency: 'INR', billable: 294, free: 0, cost: 294, unpriced: 0 }]);
    expect(mine.countries.map((x) => x.country)).toEqual(['IN']);
    expect(mine).toMatchObject({ ownNumbersOnly: true, incompleteDays: [], gaps: gaps() });
    expectFits(mine);
    expect(theirs.totals).toEqual([{ currency: 'INR', billable: 2000, free: 0, cost: 3996, unpriced: 0 }]);
    expect(theirs.countries.map((x) => x.country)).toEqual(['AE']);
    expect(theirs.numbers).toHaveLength(1);
    // Older days: the first workspace keeps them, the second has none of them.
    expect((await as(one, 'owner', (tx) => spendDetail(tx, one.id, YEAR(), 'countries'))).find((x) => x.day === ago(50))).toMatchObject({ cost: 10 });
    expect((await as(one, 'owner', (tx) => spendDetail(tx, one.id, YEAR(), 'countries'))).find((x) => x.day === ago(62))).toMatchObject({ cost: 6 });
    expect((await q('SELECT min(day)::text AS day FROM whatsapp_cost_reads WHERE account_id=$1', [two.id])).rows[0].day < ago(62)).toBe(true);
    expect(add((await report(two, YEAR())).totals).cost).toBe(3996);
    expect((await as(one, 'owner', (tx) => messageCostSummary(tx, one.id, LAST_30()))).totals).toEqual([{ currency: 'INR', billable: 294, cost: 294 }]);
    // It stays that way when the other workspace removes its number.
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='', connected_at=NULL WHERE account_id=$1", [two.id]);
    await sync(one);
    expect(add((await report(one)).totals).cost).toBe(294);
  });

  it.each(['cut off', 'empty', 'without the figures'])('takes nothing away when the answer is %s and only own numbers count', async (kind) => {
    const waba = nextDigits(), one = await workspace(`Bad ${kind}`), two = await workspace(`Beside ${kind}`);
    await number(one, waba, '911000000031', { connectedAt: `${ago(60)}T10:00:00Z` });
    for (let d = 0; d < 30; d++) meta.sent.push({ waba, phone: '911000000031', day: ago(d), volume: 10, cost: 10 });
    await sync(one);
    const card = async () => (await as(one, 'owner', (tx) => messageCostSummary(tx, one.id, LAST_30()))).totals;
    // The alert's month is the billing month, in India: on the first of a month it is ahead of the UTC days until 05:30.
    const thisMonth = (from: number) => 10 * Array.from({ length: 30 - from }, (_, i) => ago(from + i)).filter((day) => day.slice(0, 7) === usagePeriod()).length;
    const stored = async () => (await q('SELECT sum(cost)::int AS n FROM whatsapp_message_costs WHERE account_id=$1', [one.id])).rows[0].n;
    const month = async () => (await loadUsageAlertSettings({ accountId: one.id, userId: one.admin, role: 'admin' })).spend.month_to_date;
    const before = await card(), alert = await month();
    expect(before).toEqual([{ currency: 'INR', billable: 300, cost: 300 }]);
    expect(alert).toBe(thisMonth(0));
    await number(two, waba, '911000000032', { split: true, connectedAt: `${ago(3)}T12:00:00Z` });
    const bad = (on: boolean) => { meta.endless = on && kind === 'cut off' ? 'start(' : null; meta.empty = on && kind === 'empty' ? [waba] : []; meta.silent = on && kind === 'without the figures' ? [waba] : []; };
    const sent = meta.sent;
    // The cut-off answer has only part of the days.
    if (kind === 'cut off') meta.sent = sent.slice(10, 12);
    bad(true);
    await sync(one);
    // Whose the last days were is not certain yet: they have no figures, the days before keep theirs. Nothing stored is lost.
    expect(await stored()).toBe(300);
    expect(await card()).toEqual([{ currency: 'INR', billable: 260, cost: 260 }]);
    expect(await month()).toBe(thisMonth(4));
    const during = await report(one);
    expect(during.gaps).toEqual(gaps(0, 4));
    expect(add(during.totals)).toEqual({ billable: 260, free: 0, cost: 260 });
    meta.sent = sent;
    bad(false);
    await sync(one);
    // Once read by number, a bad answer takes nothing away either.
    expect(await report(one)).toMatchObject({ gaps: gaps(), totals: [{ billable: 300, cost: 300 }] });
    if (kind === 'cut off') meta.sent = [{ waba, phone: '911000000031', day: ago(1), volume: 3, cost: 3 }];
    bad(true);
    await sync(one);
    expect(await card()).toEqual(before);
    expect(await month()).toBe(alert);
    expect(await report(one)).toMatchObject({ gaps: gaps(), totals: [{ billable: 300, cost: 300 }] });
  });

  it('keeps the figures of a number for the days it was here after it went to another workspace', async () => {
    const waba = nextDigits(), first = await workspace('First home'), second = await workspace('Second home');
    const a = await number(first, waba, '911000000013', { name: 'Gone', connectedAt: `${ago(60)}T10:00:00Z` });
    await number(first, waba, '911000000026', { name: 'Stays', connectedAt: `${ago(60)}T10:00:00Z` });
    for (let d = 1; d <= 20; d++) meta.sent.push({ waba, phone: '911000000013', day: ago(d), volume: 1, cost: 1 }, { waba, phone: '911000000026', day: ago(d), volume: 1, cost: 5 });
    await sync(first);
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='', connected_at=NULL WHERE id=$1", [a.id]);
    await number(second, waba, '911000000013', { phoneId: a.phoneId, split: true, connectedAt: `${ago(6)}T12:00:00Z` });
    await sync(first);
    await sync(second);
    const old = await report(first), now = await report(second);
    // Days 7 to 20 as before; on days 5 and 6 the number changed hands, which may be either's; from day 4 on only the number that stayed.
    expect(old.totals).toEqual([{ currency: 'INR', billable: 14 * 2 + 4, free: 0, cost: 14 * 6 + 4 * 5, unpriced: 0 }]);
    expect(old.numbers.map((x) => [x.label, x.cost])).toEqual([['Stays', 90], ['Gone', 14]]);
    expect(old.gaps).toEqual(gaps(0, 2));
    expect(now.totals).toEqual([{ currency: 'INR', billable: 4, free: 0, cost: 4, unpriced: 0 }]);
    expectFits(old);
    expectFits(now);
  });

  it('touches nothing when Meta names the number in a field we do not know', async () => {
    const waba = nextDigits(), one = await workspace('Field one'), two = await workspace('Field two');
    await number(one, waba, '911000000021');
    meta.sent.push({ waba, phone: '911000000021', day: ago(2), volume: 10, cost: 10 });
    meta.phoneField = 'display_number';
    // Alone: the figures by country come, the split by number is not claimed to be complete.
    expect((await sync(one)).history).toEqual({ wabas: 1, skipped: 1 });
    expect(await report(one)).toMatchObject({ totals: [{ cost: 10 }], numbersUnreadDays: 30 - OPEN.length, gaps: gaps() });
    // With own numbers only: what is stored stays, and nobody counts it until its days are read again.
    await number(two, waba, '911000000022', { split: true, connectedAt: `${ago(90)}T10:00:00Z` });
    const card = () => as(one, 'owner', (tx) => messageCostSummary(tx, one.id, LAST_30()));
    const before = await card();
    expect(before.totals).toEqual([{ currency: 'INR', billable: 10, cost: 10 }]);
    expect((await sync(one)).recent).toMatchObject({ skipped: 1, stored: 0 });
    expect(await card()).toMatchObject({ totals: [], firstDay: null, gaps: { open: true } });
    // The days read before are not certain now; of today nothing was read.
    expect(missing(await report(one))).toBe(30 - OPEN.length);
    expect((await q('SELECT sum(cost)::int AS n FROM whatsapp_message_costs WHERE account_id=$1', [one.id])).rows[0].n).toBe(10);
  });

  it('counts only the own numbers also when the only trace of an earlier use is old figures', async () => {
    const waba = nextDigits(), mine = await workspace('Newcomer'), gone = await workspace('Gone');
    await number(mine, waba, '911000000023');
    await q("INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency) VALUES($1,$2,$3,'marketing','regular','IN',7,7,'INR')", [gone.id, waba, ago(5)]);
    meta.sent.push({ waba, phone: '911000000023', day: ago(1), volume: 1, cost: 1 }, { waba, phone: '911000000024', day: ago(5), volume: 7, cost: 7 });
    await sync(mine);
    expect(await report(mine)).toMatchObject({ ownNumbersOnly: true, totals: [{ billable: 1, cost: 1 }] });
  });

  it('keeps the lines by number equal to the total while today goes on and after a correction, on the page and in the file', async () => {
    const ws = await workspace('Today'), waba = nextDigits();
    const n = await number(ws, waba, '911000000025');
    meta.offset = 0;
    meta.sent.push({ waba, phone: '911000000025', day: today, volume: 10 });
    meta.growth = 1;
    await sync(ws);
    const r = await report(ws);
    const [own, rest] = [r.numbers.find((x) => x.id === n.id)!, r.numbers.find((x) => x.id === null)!];
    expect(own.billable).toBeGreaterThan(10);
    expect(rest.billable).toBeGreaterThan(0);
    expect(own.billable + rest.billable).toBe(r.totals[0].billable);
    // Meta took messages back between the two questions.
    await q('UPDATE whatsapp_message_costs SET volume=1 WHERE account_id=$1', [ws.id]);
    // Its numbers have more than its total now: the day is not split, and named, on the page and in the file.
    const less = await report(ws), lines = await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'numbers'));
    expect(less.numbers).toMatchObject([{ id: null, billable: 1 }]);
    expect(less.numbersIncompleteDays).toEqual([today]);
    expect(lines).toMatchObject([{ key: null, volume: 1, complete: false }]);
    expectFits(less);
  });

  it('shows days as not read while a number of ours cannot be recognised, instead of too little', async () => {
    const waba = nextDigits(), one = await workspace('No digits'), two = await workspace('Neighbour');
    const mine = await number(one, waba, '911000000014');
    await number(two, waba, '911000000015', { split: true, connectedAt: `${ago(90)}T10:00:00Z` });
    await q('UPDATE whatsapp_config SET display_phone_number=NULL WHERE id=$1', [mine.id]);
    meta.sent.push({ waba, phone: '911000000014', day: ago(1), volume: 5, cost: 5 }, { waba, phone: '911000000015', day: ago(1), volume: 7, cost: 7 });
    await sync(one);
    const r = await report(one);
    expect(r.totals).toEqual([]);
    expect(missing(r)).toBe(30 - QUIET);
    // Once the number's digits are known, its figures come.
    await q("UPDATE whatsapp_config SET display_phone_number='911000000014' WHERE id=$1", [mine.id]);
    await sync(one);
    expect(await report(one)).toMatchObject({ gaps: gaps(), totals: [{ billable: 5, cost: 5 }] });
  });

  it('reads older weeks a bounded number of questions at a time, passes a time without messages, and stays within a year', async () => {
    const ws = await workspace('History'), waba = nextDigits();
    await number(ws, waba, '911000000009');
    meta.sent.push({ waba, phone: '911000000009', day: ago(200), volume: 3, cost: 3 }, { waba, phone: '911000000009', day: ago(363), volume: 2, cost: 2 }, { waba, phone: '911000000009', day: ago(400), volume: 1, cost: 1 });
    const oldest = async () => (await q('SELECT min(day)::text AS day FROM whatsapp_cost_reads WHERE account_id=$1', [ws.id])).rows[0].day;
    await runMessageCostSync(ws.id, { now: NOW, apiBase: BASE });
    expect(meta.asked).toHaveLength(6);
    meta.asked = [];
    await syncSpendHistory(ws.id, { now: NOW, apiBase: BASE });
    expect(meta.asked.length).toBeLessThanOrEqual(PAGES_PER_RUN + 1);
    const start = await oldest();
    expect(start < ago(35)).toBe(true);
    await sync(ws);
    expect((await oldest()) < start).toBe(true);
    for (let i = 0; i < 14; i++) await sync(ws);
    expect(await oldest()).toBe(ago(363));
    const year = await report(ws, YEAR());
    expect(year.totals).toEqual([{ currency: 'INR', billable: 5, free: 0, cost: 5, unpriced: 0 }]);
    // Days Meta no longer gives stay named: they are missing, not empty.
    expect(year.gaps).toEqual(gaps(0, 2));
    const starts = meta.asked.map((url) => Number(/\.start\((\d+)\)/.exec(url)![1]) * 1000);
    expect(Math.min(...starts)).toBeGreaterThan(NOW - 365 * DAY);
    // The year is read: the last 35 days by country, the newest week by number and once more by country, and one other week by number.
    meta.asked = [];
    await sync(ws);
    expect(meta.asked).toHaveLength(9);
  });

  it('asks again for older days that were cut off or without an answer, a few times, and goes on to the others meanwhile', async () => {
    const ws = await workspace('Again'), waba = nextDigits();
    await number(ws, waba, '911000000033');
    meta.sent.push({ waba, phone: '911000000033', day: ago(40), volume: 3, cost: 3 }, { waba, phone: '911000000033', day: ago(100), volume: 5, cost: 5 });
    // Every question about the newest older week is cut off.
    const bad = `start(${Date.parse(`${addDays(ago(36), -7)}T00:00:00Z`) / 1000})`;
    meta.endless = bad;
    const asked = () => meta.asked.filter((url) => url.includes(bad) && url.includes('COUNTRY')).length;
    // Its ten pages end the first run; the next one goes on with the weeks before it.
    await sync(ws);
    await sync(ws);
    expect(asked()).toBe(1);
    expect((await q('SELECT count(*)::int AS n FROM whatsapp_cost_reads WHERE account_id=$1 AND day=$2 AND complete', [ws.id, ago(45)])).rows[0].n).toBe(1);
    for (let i = 0; i < 14; i++) await sync(ws);
    expect((await report(ws, YEAR())).incompleteDays).toContain(ago(40));
    expect(add((await report(ws, YEAR())).totals).cost).toBe(8);
    for (let i = 0; i < 8; i++) await sync(ws);
    expect(asked()).toBe(MAX_TRIES);
    // The same for a split by number that was cut off, once Meta answers whole: it is asked again.
    const other = await workspace('Once'), waba2 = nextDigits();
    await number(other, waba2, '911000000034');
    meta.sent.push({ waba: waba2, phone: '911000000034', day: ago(40), volume: 3, cost: 3 });
    for (let i = 0; i < 3; i++) await sync(other);
    expect((await report(other, YEAR())).incompleteDays).toContain(ago(40));
    meta.endless = null;
    for (let i = 0; i < 16; i++) await sync(other);
    expect(await report(other, YEAR())).toMatchObject({ incompleteDays: [], numbersIncompleteDays: [], numbersUnreadDays: 0, gaps: gaps(0, 2), totals: [{ cost: 3 }] });
  });

  it('counts an answer without the figures as not read, never as a day without messages', async () => {
    const ws = await workspace('Silent'), waba = nextDigits();
    await number(ws, waba, '911000000035');
    meta.silent = [waba];
    await sync(ws);
    expect(await report(ws)).toMatchObject({ gaps: gaps(30 - QUIET), totals: [] });
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('no_analytics');
    // With the field and nothing in it, Meta says that there was nothing; for a day that goes on, that there is nothing yet.
    Object.assign(meta, { silent: [], empty: [waba] });
    await sync(ws);
    expect(await report(ws)).toMatchObject({ gaps: gaps(), incompleteDays: [], totals: [] });
  });

  it('counts a day in the card, the wizard price and the alert only when it counts in the report', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    const waba = nextDigits(), mine = await workspace('Moved here'), other = await workspace('Was there');
    const n = await number(mine, waba, '911000000041', { addedAt: `${ago(90)}T10:00:00Z`, connectedAt: new Date(NOW).toISOString() });
    await removed(mine, n.id, `${ago(80)}T10:00:00Z`);
    await number(other, waba, '911000000041', { phoneId: n.phoneId, status: 'disconnected', split: true, addedAt: `${ago(70)}T10:00:00Z` });
    await number(other, waba, '911000000042', { split: true, connectedAt: `${ago(70)}T10:00:00Z` });
    // 31 days: on the 31st the alert's month is longer than the card's 30 days, and a day without messages is no gap.
    for (let d = 0; d < 31; d++) meta.sent.push({ waba, phone: '911000000041', day: ago(d), volume: 1, cost: 1 }, { waba, phone: '911000000042', day: ago(d), volume: 100, cost: 500 });
    await q("INSERT INTO workspace_alert_settings(account_id,usage_thresholds,spend_alert_amount,spend_alert_currency) VALUES($1,'{80,100}',400,'INR')", [mine.id]);
    const readers = async () => {
      const { card, price } = await as(mine, 'admin', async (tx) => ({ card: await messageCostSummary(tx, mine.id, LAST_30()), price: await ownRateEstimate(tx, mine.id, 'marketing', { IN: 10 }) }));
      return { card: card.totals, missing: card.gaps, price: price?.total ?? null, alert: (await loadUsageAlertSettings({ accountId: mine.id, userId: mine.admin, role: 'admin' })).spend };
    };
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    await runMessageCostSync(mine.id, { now: NOW, apiBase: BASE });
    const off = await readers();
    expect(off).toMatchObject({ card: [{ cost: 15030 }], price: 49.6 });
    expect('gaps' in off.alert || off.missing !== undefined).toBe(false);
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
    // Before anything is read with the switch on, and after it: whose the days were is not certain.
    for (const [run, all] of [[async () => {}, (n: number) => gaps(n)], [() => sync(mine), (n: number) => gaps(0, n)]] as const) {
      await run();
      expect(await report(mine)).toMatchObject({ totals: [], gaps: all(30) });
      expect(await readers()).toMatchObject({ card: [], missing: all(30), price: null, alert: { month_to_date: 0, gaps: all(Number(today.slice(8))) } });
      expect(await runSpendAlert(mine.id)).toBe(false);
    }
    // Everything is still stored; the switch off shows it as before.
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    expect(await readers()).toEqual(off);
    expect(await runSpendAlert(mine.id)).toBe(true);
  });

  it('counts what is stored for an account without a connected number, from the day the number was added to its removal', async () => {
    vi.stubEnv('USAGE_ALERT_SETTINGS_ENABLED', 'true');
    // The middle of a month, so that all days are in one month whatever the date is.
    const month = ago(45).slice(0, 7), on = (d: number) => `${month}-${String(d).padStart(2, '0')}`, range = parseRange({ preset: 'custom', from: on(1), to: on(28) }, 'UTC');
    const ws = await workspace('One gone, one goes on'), old = nextDigits(), live = nextDigits();
    const gone = await number(ws, old, '911000000051', { status: 'disconnected', addedAt: `${on(5)}T10:00:00Z` });
    await number(ws, live, '911000000052', { connectedAt: `${on(1)}T10:00:00Z` });
    await removed(ws, gone.id, `${on(20)}T10:00:00Z`);
    const store = (id: string, waba: string, days: number[], cost: number) => q(`INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency)
      SELECT $1,$2,d::date,'marketing','regular','IN',$4::int,$4::int,'INR' FROM unnest($3::text[]) d`, [id, waba, days.map(on), cost]);
    // Two days before the number came, sixteen while it was here, two after it was removed.
    await store(ws.id, old, [3, 4, ...Array.from({ length: 16 }, (_, i) => i + 5), 21, 22], 100);
    await q("INSERT INTO workspace_alert_settings(account_id,usage_thresholds,spend_alert_amount,spend_alert_currency) VALUES($1,'{80,100}',500,'INR')", [ws.id]);
    const card = () => as(ws, 'admin', (tx) => messageCostSummary(tx, ws.id, range));
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    await runMessageCostSync(ws.id, { now: NOW, apiBase: BASE });
    const off = await card();
    expect(off).toMatchObject({ totals: [{ cost: 2000 }] });
    expect(off.gaps).toBeUndefined();
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
    // Meta refuses everything: this account does not depend on it.
    meta.refuse = 'start(';
    await runMessageCostSync(ws.id, { now: NOW, apiBase: BASE });
    expect((await card()).totals).toEqual([{ currency: 'INR', billable: 1600, cost: 1600 }]);
    const r = await report(ws, range);
    expect(r.totals).toMatchObject([{ cost: 1600 }]);
    expectFits(r);
    // The four other days are named as days that may never come; the rest waits for the other account.
    expect((await card()).gaps).toEqual({ waiting: 24, never: 4, open: false });
    expect(r.incompleteDays).toHaveLength(16);
    expect(await runSpendAlert(ws.id, new Date(`${on(28)}T12:00:00Z`))).toBe(true);
    // The other account goes on; a second run adds nothing.
    meta.refuse = null;
    meta.sent.push({ waba: live, phone: '911000000052', day: ago(3), volume: 25, cost: 25 });
    await sync(ws);
    await sync(ws);
    expect((await card()).totals).toMatchObject([{ cost: 1600 }]);
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    expect(await card()).toEqual({ ...off, syncedAt: expect.any(String) });
  });

  it('keeps an account without a connected number out when another workspace has a trace of it, or nothing says when it was removed', async () => {
    const other = await workspace('Beside the gone');
    const make = async (name: string, audit = true) => {
      const ws = await workspace(name), waba = nextDigits();
      const n = await number(ws, waba, '911000000053', { status: 'disconnected', addedAt: `${ago(60)}T10:00:00Z` });
      if (audit) await removed(ws, n.id, `${ago(10)}T10:00:00Z`);
      await q("INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency) VALUES($1,$2,$3,'marketing','regular','IN',900,900,'INR')", [ws.id, waba, ago(12)]);
      return { ws, waba, n };
    };
    const alone = await make('Alone'), shared = await make('Shared account'), moved = await make('Moved number'), figures = await make('Old figures'), silent = await make('No audit row', false);
    await number(other, shared.waba, '911000000054', { split: true, connectedAt: `${ago(60)}T10:00:00Z` });
    // The number went on in another WhatsApp account.
    await number(other, nextDigits(), '911000000053', { phoneId: moved.n.phoneId, connectedAt: `${ago(9)}T10:00:00Z` });
    await q("INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency) VALUES($1,$2,$3,'marketing','regular','IN',7,7,'INR')", [other.id, figures.waba, ago(40)]);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    // Without any connected number there is no daily job: the hourly clean-up looks at them.
    await runDataRetentionSweep();
    expect((await report(alone.ws)).totals).toMatchObject([{ cost: 900 }]);
    for (const { ws } of [shared, moved, figures, silent]) expect(await report(ws), ws.id).toMatchObject({ totals: [], gaps: { waiting: 0, never: 1, open: false } });
  });

  it('keeps the days of a number when it is saved again, here or in the workspace it went to', async () => {
    const now = new Date(NOW).toISOString();
    const cameFrom = async (name: string, connectedAt: string) => {
      const waba = nextDigits(), here = await workspace(name), before = await workspace(`${name}, before`);
      const n = await number(here, waba, '911000000043', { addedAt: `${ago(100)}T10:00:00Z`, connectedAt });
      await number(before, waba, '911000000043', { phoneId: n.phoneId, status: 'disconnected', split: true, addedAt: `${ago(120)}T10:00:00Z` });
      await number(before, waba, '911000000044', { split: true, connectedAt: `${ago(120)}T10:00:00Z` });
      for (let d = 0; d < 30; d++) meta.sent.push({ waba, phone: '911000000043', day: ago(d), volume: 1, cost: 1 });
      return { here, n };
    };
    const saved = await cameFrom('Saved again', now);
    await sync(saved.here);
    expect(await report(saved.here)).toMatchObject({ gaps: gaps(), totals: [{ billable: 30 }] });
    // Removed 20 days ago and connected again 10 days ago: the days before are not certain, the days since are, also after it is saved once more.
    const { here, n } = await cameFrom('Came back', `${ago(10)}T10:00:00Z`);
    await removed(here, n.id, `${ago(20)}T10:00:00Z`);
    await sync(here);
    const since = await report(here);
    expect(since).toMatchObject({ gaps: gaps(0, 20), totals: [{ billable: 10 }] });
    await q('UPDATE whatsapp_config SET connected_at=$2 WHERE id=$1', [n.id, now]);
    await sync(here);
    expect(await report(here)).toMatchObject({ gaps: gaps(0, 20), totals: [{ billable: 10 }] });
    // It went to the other workspace, which saves it again today: our other number keeps its days.
    const left = await workspace('Left'), there = await workspace('There'), waba2 = nextDigits();
    const gone = await number(left, waba2, '911000000045', { status: 'disconnected', addedAt: `${ago(100)}T10:00:00Z` });
    await number(left, waba2, '911000000046', { connectedAt: `${ago(100)}T10:00:00Z` });
    await removed(left, gone.id, `${ago(20)}T10:00:00Z`);
    await number(there, waba2, '911000000045', { phoneId: gone.phoneId, split: true, addedAt: `${ago(20)}T12:00:00Z`, connectedAt: now });
    for (let d = 0; d < 30; d++) meta.sent.push({ waba: waba2, phone: '911000000045', day: ago(d), volume: 100, cost: 100 }, { waba: waba2, phone: '911000000046', day: ago(d), volume: 1, cost: 1 });
    await sync(left);
    // Day 20 changed hands. The days before it had both numbers here.
    expect(await report(left)).toMatchObject({ gaps: gaps(0, 1), totals: [{ billable: 9 * 101 + 20 }] });
  });

  it('asks again for every older day after a long outage, and one refused week holds no other up', async () => {
    const ws = await workspace('Outage'), waba = nextDigits();
    await number(ws, waba, '911000000047');
    for (const d of [2, 40, 300]) meta.sent.push({ waba, phone: '911000000047', day: ago(d), volume: 1, cost: 1 });
    await sync(ws);
    // Before the outage some older days were read and were not whole, the others were not read yet.
    await q('DELETE FROM whatsapp_cost_reads WHERE account_id=$1 AND day<$2', [ws.id, ago(50)]);
    expect((await q('UPDATE whatsapp_cost_reads SET complete=false WHERE account_id=$1 AND day<$2', [ws.id, ago(35)])).rowCount).toBeGreaterThan(0);
    // Refused, then answered without the figures: neither is an answer that was read.
    for (const bad of [{ refuseDay: ago(40) }, { refuseDay: null, refuse: waba }, { refuse: null, silent: [waba] }]) {
      Object.assign(meta, bad);
      for (let i = 0; i <= MAX_TRIES; i++) await sync(ws, NOW - i * DAY);
    }
    const read = async (from: number) => (await q('SELECT count(*)::int AS n FROM whatsapp_cost_reads WHERE account_id=$1 AND day<=$2 AND known', [ws.id, ago(from)])).rows[0].n;
    expect(await read(60)).toBeGreaterThan(0);
    expect((await q('SELECT coalesce(max(tries),0)::int AS n FROM whatsapp_cost_reads WHERE account_id=$1', [ws.id])).rows[0].n).toBe(0);
    meta.silent = [];
    for (let i = 0; i < 16; i++) await sync(ws);
    // The runs of the days before went further back.
    expect(await report(ws, YEAR())).toMatchObject({ gaps: gaps(), totals: [{ billable: 3 }] });
  });

  it('never notes a day as complete before it has ended for the account', async () => {
    const ws = await workspace('Tomorrow'), waba = nextDigits();
    await number(ws, waba, '911000000048');
    // West of UTC the day before yesterday can still go on: 09:59 UTC is 23:59 there.
    const at = (day: string, time: string) => Date.parse(`${day}T${time}:00Z`);
    meta.sent.push({ waba, phone: '911000000048', day: ago(3), volume: 1, cost: 1 });
    const rows = async () => (await q("SELECT day::text, complete, numbers_complete AS split FROM whatsapp_cost_reads WHERE account_id=$1 AND day >= $2 ORDER BY day DESC", [ws.id, ago(3)])).rows;
    await sync(ws, at(ago(2), '09:59'));
    expect(await rows()).toEqual([{ day: ago(3), complete: false, split: false }]);
    await sync(ws, at(ago(2), '10:01'));
    expect(await rows()).toEqual([{ day: ago(3), complete: true, split: true }]);
  });

  it('counts a message once when Meta moved it to another category and the answer is cut off', async () => {
    const ws = await workspace('Moved category'), waba = nextDigits();
    const n = await number(ws, waba, '911000000049');
    const row: Sent = { waba, phone: '911000000049', day: ago(3), volume: 10, cost: 10 };
    meta.sent.push(row);
    await sync(ws);
    meta.endless = 'start(';
    // Fewer than are stored: the day stays as it is. At least as many: the day is the new answer's.
    for (const [change, volume, category] of [[{ category: 'utility', volume: 9, cost: 9 }, 10, 'marketing'], [{ volume: 12, cost: 12 }, 12, 'utility']] as const) {
      Object.assign(row, change);
      await sync(ws);
      const r = await report(ws);
      expect(r.categories).toMatchObject([{ category, billable: volume, cost: volume }]);
      expect(r.numbers).toMatchObject([{ id: n.id, billable: volume, cost: volume }]);
      expect(r.incompleteDays).toContain(ago(3));
      expect(r.numbersIncompleteDays).toContain(ago(3));
    }
  });

  it('runs four times at once without a deadlock', async () => {
    const ws = await workspace('Four'), waba = nextDigits();
    await number(ws, waba, '911000000036');
    for (let d = 0; d < 34; d++) for (const country of ['IN', 'AE', 'US', 'DE', 'BR']) for (const category of ['marketing', 'utility', 'service'])
      meta.sent.push({ waba, phone: '911000000036', day: ago(d), country, category, volume: 2, cost: 1 });
    for (let round = 0; round < 3; round++) await Promise.all([1, 2, 3, 4].map(() => sync(ws)));
    expect((await report(ws)).totals).toEqual([{ currency: 'INR', billable: 900, free: 0, cost: 450, unpriced: 0 }]);
  });

  it('has no line without a number when only rounding is left', async () => {
    const ws = await workspace('Rounding'), waba = nextDigits();
    await number(ws, waba, '911000000037');
    for (const country of ['IN', 'AE', 'US']) meta.sent.push({ waba, phone: '911000000037', day: ago(1), country, volume: 1, cost: 1 / 3 });
    await sync(ws);
    expect((await report(ws)).numbers.map((x) => x.id === null)).toEqual([false]);
    expect((await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'numbers'))).map((x) => x.key === null)).toEqual([false]);
  });

  it('leaves the old figures and their time when Meta refuses, and goes on by country when only the question by number is refused', async () => {
    const ws = await workspace('Refused'), waba = nextDigits();
    await number(ws, waba, '911000000010');
    meta.sent.push({ waba, phone: '911000000010', day: ago(1), volume: 10, cost: 8 });
    meta.refuse = 'PHONE';
    expect((await sync(ws)).history).toEqual({ wabas: 1, skipped: 1 });
    const half = await report(ws);
    expect(half.totals).toMatchObject([{ cost: 8 }]);
    expect(half.numbers).toMatchObject([{ id: null, cost: 8 }]);
    expect(half.numbersUnreadDays).toBe(29);
    expect(missing(await report(ws, YEAR()))).toBeLessThan(330);
    meta.refuse = null;
    await sync(ws);
    const good = await report(ws);
    meta.refuse = waba;
    expect((await sync(ws)).recent).toMatchObject({ skipped: 1, stored: 0 });
    const kept = await report(ws);
    expect(kept.totals).toEqual(good.totals);
    expect(kept.numbers).toEqual(good.numbers);
    expect(kept.lastReadAt).toBe(good.lastReadAt);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/secret detail|9110|token/);
  });

  it('is empty, not zero, for a workspace without figures', async () => {
    const r = await report(await workspace('Empty'));
    expect(r).toMatchObject({ totals: [], months: [], countries: [], categories: [], numbers: [], estimate: [], noAmounts: false, lastReadAt: null });
    expect(r.gaps).toBeUndefined();
  });

  it('is read by owners and admins of the workspace only; the app role cannot write, the identity role sees nothing', async () => {
    const ws = await workspace('Roles'), other = await workspace('Other'), waba = nextDigits();
    await number(ws, waba, '911000000016');
    meta.sent.push({ waba, phone: '911000000016', day: ago(1), volume: 10, cost: 8 });
    await sync(ws);
    for (const role of ['owner', 'admin'] as const) expect((await report(ws, LAST_30(), role)).totals).toHaveLength(1);
    expect((await report(ws, LAST_30(), 'agent')).totals).toEqual([]);
    for (const table of ['whatsapp_number_costs', 'whatsapp_cost_reads']) {
      const count = (who: Workspace, role: 'owner' | 'agent') => as(who, role, (tx) => tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table}`).then((r) => r[0].n));
      expect(await count(ws, 'owner'), table).toBeGreaterThan(0);
      expect(await count(ws, 'agent'), table).toBe(0);
      expect(await count(other, 'owner'), table).toBe(0);
      await expect(as(ws, 'owner', (tx) => tx.$executeRawUnsafe(`DELETE FROM ${table}`)), table).rejects.toThrow();
      await expect(as(ws, 'owner', (tx) => tx.$executeRawUnsafe(`UPDATE ${table} SET day=day`)), table).rejects.toThrow();
      const { rows: [grant] } = await q("SELECT has_table_privilege('bodhinox_auth', $1, 'SELECT') AS auth, has_table_privilege('bodhinox_app', $1, 'INSERT') AS app", [table]);
      expect(grant, table).toEqual({ auth: false, app: false });
    }
    // The worker, working for another workspace, reaches none of it; the app role cannot ask who else uses an account.
    expect(await withTenant({ accountId: other.id, role: 'owner' }, (tx) => tx.$executeRaw`DELETE FROM whatsapp_number_costs`, getWorkerPrisma())).toBe(0);
    await expect(as(ws, 'owner', (tx) => tx.$queryRaw`SELECT * FROM whatsapp_spend_scope('1')`)).rejects.toThrow();
    // The key keeps a number inside its workspace.
    const foreign = await number(other, nextDigits(), '911000000017');
    await expect(withTenant({ accountId: ws.id, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO whatsapp_number_costs
      (account_id,waba_id,whatsapp_config_id,day,category,pricing_type,volume) VALUES(${ws.id}::uuid,'1',${foreign.id}::uuid,'2026-01-01','marketing','regular',1)`, getWorkerPrisma())).rejects.toThrow();
  });

  it('puts the estimate before sending and AI credits beside the spend, and keeps AI credits from an admin without billing', async () => {
    const ws = await workspace('Beside');
    await q(`INSERT INTO campaign_cost_spend(account_id,month,broadcast_id,claimed_minor,messages,unpriced)
      VALUES($1,date_trunc('month',now())::date,$2,12550.5,100,0),($1,(date_trunc('month',now()) - interval '1 month')::date,$2,0,7,7)`, [ws.id, randomUUID()]);
    await q("INSERT INTO usage_counters(account_id,metric,period,value) VALUES($1,'ai_credit_quarters',$2,10)", [ws.id, today.slice(0, 7)]);
    const range = parseRange({ preset: 'custom', from: ago(31), to: today }, 'UTC');
    const r = await report(ws, range, 'admin');
    expect(r.totals).toEqual([]);
    expect(r.estimate[0]).toEqual({ month: today.slice(0, 7), currency: 'INR', messages: 100, unpriced: 0, amountMinor: 12550.5 });
    // Nothing had a price: not known, never zero.
    expect(r.estimate[1]).toMatchObject({ messages: 7, unpriced: 7, amountMinor: null });
    expect(r.aiCredits?.months).toEqual([{ month: today.slice(0, 7), credits: 2.5 }]);
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'admin','settings.billing',$2)", [ws.id, ws.owner]);
    expect((await report(ws, range, 'admin')).aiCredits).toBeNull();
    expect((await report(ws, range, 'owner')).aiCredits).not.toBeNull();
  });

  it('loses figures per number and days read after 25 months, and keeps the figures by country', async () => {
    const ws = await workspace('Old'), waba = nextDigits();
    const n = await number(ws, waba, '911000000020');
    const left = (table: string) => q(`SELECT day FROM ${table} WHERE account_id=$1`, [ws.id]).then((r) => r.rows.length);
    for (const age of ['24 months', '26 months']) {
      await q("INSERT INTO whatsapp_cost_reads(account_id,waba_id,day,complete,numbers_complete,own_numbers_only) VALUES($1,$2,(now() - $3::interval)::date,true,true,false)", [ws.id, waba, age]);
      await q("INSERT INTO whatsapp_number_costs(account_id,waba_id,whatsapp_config_id,day,category,pricing_type,volume) VALUES($1,$2,$3,(now() - $4::interval)::date,'marketing','regular',1)", [ws.id, waba, n.id, age]);
      await q("INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume) VALUES($1,$2,(now() - $3::interval)::date,'marketing','regular','IN',1)", [ws.id, waba, age]);
    }
    vi.spyOn(console, 'info').mockImplementation(() => {});
    expect((await runDataRetentionSweep()).numberCosts).toBeGreaterThanOrEqual(2);
    expect([await left('whatsapp_number_costs'), await left('whatsapp_cost_reads'), await left('whatsapp_message_costs')]).toEqual([1, 1, 2]);
  });

  it('refuses a download with too many lines and an unknown split', async () => {
    const ws = await workspace('Too many'), waba = nextDigits();
    await number(ws, waba, '911000000018');
    for (let d = 1; d <= 3; d++) meta.sent.push({ waba, phone: '911000000018', day: ago(d), volume: 1, cost: 1 });
    await sync(ws);
    await expect(as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'countries', 2))).rejects.toMatchObject({ code: 'range_too_long' });
    expect(await as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'countries', 3))).toHaveLength(3);
    await expect(as(ws, 'owner', (tx) => spendDetail(tx, ws.id, LAST_30(), 'everything'))).rejects.toThrow('Invalid detail');
  });

  it('reads a month of a workspace with two years of figures through the keys, with row rules on', async () => {
    const ws = await workspace('Large'), waba = nextDigits();
    const n = await number(ws, waba, '911000000019');
    await q(`INSERT INTO whatsapp_cost_reads(account_id,waba_id,day,complete,numbers_complete,own_numbers_only)
      SELECT $1,$2,current_date - d,true,true,false FROM generate_series(0,729) d`, [ws.id, waba]);
    await q(`INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency)
      SELECT $1,$2,current_date - d,c,'regular',chr(65 + k / 26) || chr(65 + k % 26),10,8,'INR'
      FROM generate_series(0,729) d, unnest(ARRAY['marketing','utility','authentication']) c, generate_series(0,29) k`, [ws.id, waba]);
    await q(`INSERT INTO whatsapp_number_costs(account_id,waba_id,whatsapp_config_id,day,category,pricing_type,volume,cost,currency)
      SELECT $1,$2,$3,current_date - d,'type_' || chr(97 + k / 26) || chr(97 + k % 26),'regular',10,8,'INR' FROM generate_series(0,729) d, generate_series(0,29) k`, [ws.id, waba, n.id]);
    await q('ANALYZE whatsapp_cost_reads'); await q('ANALYZE whatsapp_message_costs'); await q('ANALYZE whatsapp_number_costs');
    const range = LAST_30();
    const plans = await as(ws, 'owner', async (tx) => {
      const seen: string[] = [];
      const explain = { $queryRaw: async (query: Prisma.Sql) => {
        seen.push(JSON.stringify(await tx.$queryRaw(Prisma.sql`EXPLAIN (FORMAT JSON) ${query}`)));
        return [];
      } } as unknown as TenantTransaction;
      await spendDetail(explain, ws.id, range, 'countries');
      await spendDetail(explain, ws.id, range, 'numbers');
      return seen;
    });
    expect(plans).toHaveLength(2);
    expect(plans[0]).toContain('whatsapp_message_costs_pkey');
    expect(plans[1]).toContain('whatsapp_number_costs_pkey');
    for (const plan of plans) expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"whatsapp_(message|number)_costs"/);
    const started = Date.now();
    expect((await report(ws, YEAR())).countries.length).toBe(30);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
