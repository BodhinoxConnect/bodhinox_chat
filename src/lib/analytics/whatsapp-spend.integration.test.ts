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
import { loadUsageAlertSettings } from '@/lib/billing/usage-alert-settings';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { encrypt } from '@/lib/whatsapp/encryption';
import { runMessageCostSync } from '@/lib/whatsapp/message-cost-sync';
import { syncSpendHistory } from '@/lib/whatsapp/spend-sync';
import { messageCostSummary, ownRateEstimate } from './message-costs';
import { addDays, parseRange } from './range';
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
  /** Questions with this text never end: every page names a next one. */
  endless: null as string | null,
  asked: [] as string[],
  /** The field that carries the number. */
  phoneField: 'phone_number',
  /** Messages today grows by with every question. */
  growth: 0,
};

function answer(url: string): Response {
  meta.asked.push(url);
  if (meta.refuse && url.includes(meta.refuse)) return Response.json({ error: { message: 'secret detail' } }, { status: 400 });
  const waba = new URL(url).pathname.split('/')[2];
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

async function number(ws: Workspace, waba: string, phone: string, extra: { phoneId?: string; name?: string; status?: string; connectedAt?: string; split?: boolean } = {}) {
  const phoneId = extra.phoneId ?? nextDigits();
  // A trigger keeps new connections of one WhatsApp account in one workspace; accounts split before it stay split. Only such a state skips it.
  if (extra.split) await q("SET session_replication_role = 'replica'");
  const { rows: [row] } = await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,display_phone_number,display_name,connected_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id::text`,
  [ws.id, ws.owner, phoneId, waba, extra.status === 'disconnected' ? '' : encrypt('token'), extra.status ?? 'connected', phone, extra.name ?? null, extra.connectedAt ?? null]);
  if (extra.split) await q("SET session_replication_role = 'origin'");
  return { id: row.id as string, phoneId };
}

const LAST_30 = () => parseRange({ preset: '30d' }, 'UTC');
const YEAR = () => parseRange({ preset: 'custom', from: ago(365), to: today }, 'UTC');
const as = <T>(ws: Workspace, role: 'owner' | 'admin' | 'agent', work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: ws.id, userId: ws[role], role }, work);
const report = (ws: Workspace, range = LAST_30(), role: 'owner' | 'admin' | 'agent' = 'owner') => as(ws, role, (tx) => spendReport(tx, ws.id, range, role));
const sync = async (ws: Workspace, now = NOW) => {
  const recent = await runMessageCostSync(ws.id, { now, apiBase: BASE });
  return { recent, history: await syncSpendHistory(ws.id, { now, apiBase: BASE }) };
};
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
    Object.assign(meta, { sent: [], currency: {}, offset: 5.5, edge: 'whole', refuse: null, endless: null, asked: [], phoneField: 'phone_number', growth: 0 });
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
    expect(r.unreadDays).toBe(0);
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
    for (let i = 0; i < 6; i++) await sync(ws);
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
    expect(cut.incompleteDays).toEqual([5, 4, 3, 2, 1, 0].map(ago));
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

  it('never shows one of two workspaces on the same WhatsApp account the spend of the other', async () => {
    const waba = nextDigits(), one = await workspace('Shared one'), two = await workspace('Shared two');
    await number(one, waba, '911000000011', { name: 'One' });
    meta.sent.push({ waba, phone: '911000000011', day: ago(2), volume: 10, cost: 10 }, { waba, phone: '911000000012', day: ago(2), country: 'AE', volume: 500, cost: 999 });
    for (let d = 40; d < 60; d++) meta.sent.push({ waba, phone: '911000000012', day: ago(d), country: 'AE', volume: 500, cost: 999 });
    // Alone on the account: its whole figures, the unknown number without a name.
    await sync(one);
    expect(add((await report(one)).totals).cost).toBe(1009);
    // The account is split, the other number in a second workspace: from the next reading each has only its own, in every split and for every day.
    await number(two, waba, '911000000012', { name: 'Two', split: true });
    await sync(one);
    await sync(two);
    for (const [ws, cost, country] of [[one, 10, 'IN'], [two, 999, 'AE']] as const) {
      const r = await report(ws);
      expect(add(r.totals).cost).toBe(cost);
      expect(r.countries.map((x) => x.country)).toEqual([country]);
      expect(r.numbers).toHaveLength(1);
      expect(r.ownNumbersOnly).toBe(true);
      expectFits(r);
    }
    expect(add((await report(one, YEAR())).totals).cost).toBe(10);
    for (const by of ['countries', 'numbers']) {
      const lines = await as(one, 'owner', (tx) => spendDetail(tx, one.id, YEAR(), by));
      expect(lines.map((x) => x.cost)).toEqual([10]);
    }
    // The present card is no wider: the days were replaced.
    expect((await as(one, 'owner', (tx) => messageCostSummary(tx, one.id, YEAR()))).totals).toEqual([{ currency: 'INR', billable: 10, cost: 10 }]);
    // It stays that way when the other workspace removes its number.
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE account_id=$1", [two.id]);
    await sync(one);
    expect(add((await report(one)).totals).cost).toBe(10);
  });

  it('touches nothing when Meta names the number in a field we do not know', async () => {
    const waba = nextDigits(), one = await workspace('Field one'), two = await workspace('Field two');
    await number(one, waba, '911000000021');
    meta.sent.push({ waba, phone: '911000000021', day: ago(2), volume: 10, cost: 10 });
    meta.phoneField = 'display_number';
    // Alone: the figures by country come, the split by number is not claimed to be complete.
    expect((await sync(one)).history).toEqual({ wabas: 1, skipped: 1 });
    expect(await report(one)).toMatchObject({ totals: [{ cost: 10 }], numbersUnreadDays: 30, unreadDays: 0 });
    // Shared: what the present card and the spend alert add up stays as it was, and the report shows none of it.
    await number(two, waba, '911000000022', { split: true });
    const card = () => as(one, 'owner', (tx) => messageCostSummary(tx, one.id, LAST_30()));
    const before = await card();
    expect(before.totals).toEqual([{ currency: 'INR', billable: 10, cost: 10 }]);
    expect((await sync(one)).recent).toMatchObject({ skipped: 1, stored: 0 });
    expect((await card()).totals).toEqual(before.totals);
    expect(await report(one)).toMatchObject({ totals: [], unreadDays: 30 });
  });

  it('counts an account as shared when another workspace only has old figures of it', async () => {
    const waba = nextDigits(), mine = await workspace('Newcomer'), gone = await workspace('Gone');
    await number(mine, waba, '911000000023');
    await q("INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency) VALUES($1,$2,$3,'marketing','regular','IN',7,7,'INR')", [gone.id, waba, ago(5)]);
    meta.sent.push({ waba, phone: '911000000023', day: ago(1), volume: 1, cost: 1 }, { waba, phone: '911000000024', day: ago(5), volume: 7, cost: 7 });
    await sync(mine);
    expect(await report(mine)).toMatchObject({ ownNumbersOnly: true, totals: [{ billable: 1, cost: 1 }] });
  });

  it('never lets the numbers add up to more than the total while today goes on, and never shows less than nothing', async () => {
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
    expect((await report(ws)).numbers.map((x) => x.id)).toEqual([n.id]);
  });

  it('gives a number that moved between workspaces only the days after it came', async () => {
    const waba = nextDigits(), first = await workspace('First home'), second = await workspace('Second home');
    const { phoneId } = await number(first, waba, '911000000013', { status: 'disconnected' });
    await number(second, waba, '911000000013', { phoneId, connectedAt: `${ago(3)}T10:00:00Z` });
    for (let d = 1; d <= 6; d++) meta.sent.push({ waba, phone: '911000000013', day: ago(d), volume: 1, cost: 1 });
    await sync(second);
    const r = await report(second);
    expect(r.totals).toEqual([{ currency: 'INR', billable: 2, free: 0, cost: 2, unpriced: 0 }]);
    expectFits(r);
  });

  it('shows the days of a shared account as not read while a number of ours cannot be recognised, instead of too little', async () => {
    const waba = nextDigits(), one = await workspace('No digits'), two = await workspace('Neighbour');
    const mine = await number(one, waba, '911000000014');
    await number(two, waba, '911000000015', { split: true });
    await q('UPDATE whatsapp_config SET display_phone_number=NULL WHERE id=$1', [mine.id]);
    meta.sent.push({ waba, phone: '911000000014', day: ago(1), volume: 5, cost: 5 }, { waba, phone: '911000000015', day: ago(1), volume: 7, cost: 7 });
    await sync(one);
    const r = await report(one);
    expect(r.totals).toEqual([]);
    expect(r.unreadDays).toBe(30);
    // Once the number's digits are known, its figures come.
    await q("UPDATE whatsapp_config SET display_phone_number='911000000014' WHERE id=$1", [mine.id]);
    await sync(one);
    expect(await report(one)).toMatchObject({ unreadDays: 0, totals: [{ billable: 5, cost: 5 }] });
  });

  it('reads one older month per run, passes a month without messages, and never asks further back than a year', async () => {
    const ws = await workspace('History'), waba = nextDigits();
    await number(ws, waba, '911000000009');
    meta.sent.push({ waba, phone: '911000000009', day: ago(200), volume: 3, cost: 3 }, { waba, phone: '911000000009', day: ago(363), volume: 2, cost: 2 }, { waba, phone: '911000000009', day: ago(400), volume: 1, cost: 1 });
    const oldest = async () => (await q('SELECT min(day)::text AS day FROM whatsapp_cost_reads WHERE account_id=$1', [ws.id])).rows[0].day;
    await sync(ws);
    expect(await oldest()).toBe(ago(65));
    expect((await report(ws, YEAR())).unreadDays).toBe(300);
    await sync(ws);
    expect(await oldest()).toBe(ago(95));
    for (let i = 0; i < 9; i++) await sync(ws);
    expect(await oldest()).toBe(ago(363));
    const year = await report(ws, YEAR());
    expect(year.totals).toEqual([{ currency: 'INR', billable: 5, free: 0, cost: 5, unpriced: 0 }]);
    // Days Meta no longer gives stay named: they are missing, not empty.
    expect(year.unreadDays).toBe(2);
    const starts = meta.asked.map((url) => Number(/\.start\((\d+)\)/.exec(url)![1]) * 1000);
    expect(Math.min(...starts)).toBeGreaterThan(NOW - 365 * DAY);
    // The year is read: a run asks only for the last 35 days, by country and by number, and once more for the newest week.
    meta.asked = [];
    await sync(ws);
    expect(meta.asked).toHaveLength(13);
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
    expect(half.numbersUnreadDays).toBe(30);
    expect((await report(ws, YEAR())).unreadDays).toBe(300);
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
    expect(r).toMatchObject({ totals: [], months: [], countries: [], categories: [], numbers: [], estimate: [], noAmounts: false, lastReadAt: null, unreadDays: 0 });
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
