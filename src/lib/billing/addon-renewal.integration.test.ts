// Recurring add-ons on PostgreSQL: a purchase renews with the subscription, one row per period
// however often the renewal is reported or by how many workers, an unclear provider answer grants
// nothing and is never re-sent, cancelling keeps the current period, a suspended or cancelled
// subscription renews nothing, AI message packs stay one-time, and another workspace is never touched.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { addonPacks, cancelAddon, chargeAddonRenewals, listAddons, purchaseAddon, queueAddonRenewals, reconcilePendingAddons } from './addons';
import { getEntitlements } from './entitlements';
import type { BillingProvider, BillingSubscription, BillingWebhookEvent, ProviderResult, ProviderSubscriptionState } from './provider';
import { toSubscriptionStatus } from './provider';
import { handleBillingEventJob, readSubscription, recordBillingEvent } from './subscriptions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
Object.assign(process.env, {
  BILLING_SELLER_STATE_CODE: '29',
  BILLING_ADDON_PRICES: JSON.stringify([
    { kind: 'extra_seats', quantity: 1, amount_minor: 49900 },
    { kind: 'extra_numbers', quantity: 1, amount_minor: 99900, amount_minor_quarter: 269900 },
    { kind: 'ai_messages', quantity: 100, amount_minor: 9900 },
  ]),
});

const tag = randomUUID().slice(0, 6);
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), ownerB = randomUUID();
const plan = `rnw_${tag}`;
const subA = `sub_N${tag}A`, subB = `sub_N${tag}B`;
const agentCtx = (accountId: string, userId: string): TenantContext => ({ accountId, userId, role: 'owner' });
const DAY = 86_400_000;
const packs = addonPacks();
const pack = (kind: string) => packs.find((p) => p.kind === kind)!;
let owner: pg.Client;
let eventSeq = 0;

/** Razorpay stand-in: subscriptions tests move between periods, and an add-on answer per call. */
class FakeProvider {
  readonly name = 'razorpay' as const;
  subs = new Map<string, BillingSubscription>();
  addonOutcome: 'ok' | 'rejected' | 'unknown' = 'ok';
  found: ProviderResult<{ id: string } | null> = { outcome: 'unknown' };
  created: { reference: string; amountMinor: number; quantity: number; subscriptionId: string }[] = [];
  set(id: string, state: ProviderSubscriptionState, currentStart: Date, currentEnd: Date) {
    const sub: BillingSubscription = { id, planId: `plan_unmapped_${tag}`, customerId: null, state, status: toSubscriptionStatus(state),
      currentStart, currentEnd, startAt: null, endedAt: null, shortUrl: null, hasScheduledChanges: false, notes: {} };
    this.subs.set(id, sub);
    return sub;
  }
  async createAddon(args: { reference: string; amountMinor: number; quantity: number; subscriptionId: string }): Promise<ProviderResult<{ id: string }>> {
    this.created.push({ reference: args.reference, amountMinor: args.amountMinor, quantity: args.quantity, subscriptionId: args.subscriptionId });
    // Slow enough for two workers to overlap.
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.addonOutcome === 'ok') return { outcome: 'ok', value: { id: `ao_${randomUUID().slice(0, 12)}` } };
    if (this.addonOutcome === 'rejected') return { outcome: 'rejected', reason: 'invalid_request', httpStatus: 400 };
    return { outcome: 'unknown' };
  }
  async findAddon(): Promise<ProviderResult<{ id: string } | null>> { return this.found; }
  async fetchSubscription(id: string): Promise<ProviderResult<BillingSubscription>> {
    const sub = this.subs.get(id);
    return sub ? { outcome: 'ok', value: sub } : { outcome: 'rejected', reason: 'not_found', httpStatus: 404 };
  }
}
const fake = new FakeProvider();
const provider = fake as unknown as BillingProvider;

/** Stores a verified event like the webhook route and runs its job twice (a redelivered job). */
async function deliver(type: string, sub: BillingSubscription) {
  const event: BillingWebhookEvent = { type, subscriptionId: sub.id, state: sub.state, planId: sub.planId, paymentId: null, invoiceId: null,
    amountMinor: null, currency: null, currentStart: sub.currentStart, currentEnd: sub.currentEnd, notes: {}, createdAt: null };
  const eventId = `evt_N${tag}_${++eventSeq}`;
  expect(await recordBillingEvent(eventId, event)).toBe(true);
  const { id } = (await owner.query('SELECT id FROM billing_events WHERE event_id=$1', [eventId])).rows[0];
  await handleBillingEventJob({ eventId: id }, provider);
  await handleBillingEventJob({ eventId: id }, provider);
}

type Row = { id: string; kind: string; status: string; renews: boolean; renews_add_on_id: string | null; starts_at: Date; ends_at: Date | null;
  amount_minor: string | null; provider_marker: boolean; provider_addon_id: string | null };
const rows = async (accountId: string): Promise<Row[]> => (await owner.query(`SELECT id::text, kind, status, renews, renews_add_on_id::text, starts_at, ends_at,
  amount_minor::text, provider_marker, provider_addon_id FROM add_ons WHERE account_id=$1 ORDER BY created_at, id`, [accountId])).rows;
const renewalsOf = async (id: string): Promise<Row[]> => (await rows(accountA)).filter((r) => r.renews_add_on_id === id);
const period = async (accountId: string) => (await owner.query('SELECT current_period_start, current_period_end FROM account_subscriptions WHERE account_id=$1', [accountId])).rows[0] as
  { current_period_start: Date; current_period_end: Date };
const seats = async () => (await withTenant(agentCtx(accountA, ownerA), (tx) => getEntitlements(tx, accountA))).limits.seats;
const renewalNotices = async (accountId: string) => (await owner.query(
  "SELECT DISTINCT dedupe_key FROM notifications WHERE account_id=$1 AND type='billing' AND dedupe_key LIKE 'billing:addon_renewal_failed:%'", [accountId])).rows.map((r) => r.dedupe_key);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('recurring add-ons on PostgreSQL', { timeout: 120_000 }, () => {
  let seatRow = '', aiRow = '', bRow = '';
  let bBefore: Row[] = [];

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Renewal test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, adminA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Renew A',$2),($3,'Renew B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($4,$5,'owner')", [accountA, ownerA, adminA, accountB, ownerB]);
    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Renew',903,'{}','{"seats":3,"whatsapp_numbers":1,"ai_messages":10}')`, [plan]);
    for (const [account, sub] of [[accountA, subA], [accountB, subB]])
      await owner.query(`INSERT INTO account_subscriptions(account_id, plan_id, status, "interval", provider, provider_subscription_id, current_period_start, current_period_end)
        VALUES($1,$2,'active','month','razorpay',$3, now() - interval '1 day', now() + interval '10 days')`, [account, plan, sub]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query("DELETE FROM jobs WHERE type='billing.email' AND tenant_id = ANY($1::uuid[])", [[accountA, accountB]]);
      await owner.query("DELETE FROM jobs WHERE dedupe_key IN (SELECT 'billing-event:' || id FROM billing_events WHERE event_id LIKE $1)", [`evt_N${tag}_%`]);
      await owner.query('DELETE FROM billing_events WHERE event_id LIKE $1', [`evt_N${tag}_%`]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, adminA, ownerB]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('buys a recurring add-on that renews, and an AI pack that does not', async () => {
    const seat = await purchaseAddon(provider, { accountId: accountA, userId: adminA, pack: pack('extra_seats'), packs: 2 });
    const ai = await purchaseAddon(provider, { accountId: accountA, userId: adminA, pack: pack('ai_messages'), packs: 1 });
    const b = await purchaseAddon(provider, { accountId: accountB, userId: ownerB, pack: pack('extra_seats'), packs: 1 });
    expect([seat.status, ai.status, b.status]).toEqual(['active', 'active', 'active']);
    [seatRow, aiRow, bRow] = [seat.id, ai.id, b.id];
    const [s, a] = await rows(accountA);
    expect(s).toMatchObject({ kind: 'extra_seats', status: 'active', renews: true, amount_minor: String(2 * 58882) });
    expect(s.ends_at!.getTime()).toBe((await period(accountA)).current_period_end.getTime());
    expect(a).toMatchObject({ kind: 'ai_messages', status: 'active', renews: false });
    expect(await seats()).toBe(5);
    // Admins see whether it renews; never the provider's ids.
    const listed = await withTenant({ accountId: accountA, userId: adminA, role: 'admin' }, (tx) => listAddons(tx, accountA));
    expect(listed.find((r) => r.id === seatRow)).toMatchObject({ renews: true });
    expect(JSON.stringify(listed)).not.toMatch(/ao_/);
    bBefore = await rows(accountB);
  });

  it('renews once per period, however often the renewal is reported', async () => {
    const old = await period(accountA);
    const next = fake.set(subA, 'active', old.current_period_end, new Date(old.current_period_end.getTime() + 30 * DAY));
    // Razorpay reports one renewal twice (subscription.charged and invoice.paid), and each job runs twice.
    await deliver('subscription.charged', next);
    await deliver('invoice.paid', next);
    expect((await period(accountA)).current_period_end.getTime()).toBe(next.currentEnd!.getTime());
    const renewed = await renewalsOf(seatRow);
    expect(renewed).toHaveLength(1);
    expect(renewed[0]).toMatchObject({ kind: 'extra_seats', status: 'active', renews: true, amount_minor: String(2 * 58882), provider_marker: true });
    expect(renewed[0].starts_at.getTime()).toBe(old.current_period_end.getTime());
    expect(renewed[0].ends_at!.getTime()).toBe(next.currentEnd!.getTime());
    // Charged once, as one item for the whole renewal, on this workspace's subscription.
    expect(fake.created.filter((c) => c.reference === renewed[0].id)).toEqual([{ reference: renewed[0].id, amountMinor: 2 * 58882, quantity: 1, subscriptionId: subA }]);
    // AI messages are one-time; the other workspace is untouched.
    expect(await renewalsOf(aiRow)).toEqual([]);
    expect(await rows(accountB)).toEqual(bBefore);
  });

  it('queues and charges one renewal per add-on under two concurrent workers; an unclear answer grants nothing and is never re-sent', async () => {
    const number = await purchaseAddon(provider, { accountId: accountA, userId: adminA, pack: pack('extra_numbers'), packs: 1 });
    expect(number.status).toBe('active');
    const [seat2] = await renewalsOf(seatRow);
    const prev = (await withTenant(agentCtx(accountA, ownerA), (tx) => readSubscription(tx, accountA), getWorkerPrisma()))!;
    const next = { ...prev, interval: 'quarter' as const, currentPeriodStart: prev.currentPeriodEnd, currentPeriodEnd: new Date(prev.currentPeriodEnd!.getTime() + 90 * DAY) };
    const queue = () => withTenant(agentCtx(accountA, ownerA), (tx) => queueAddonRenewals(tx, accountA, prev, next), getWorkerPrisma());
    const counts = await Promise.all([queue(), queue()]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(await renewalsOf(seat2.id)).toHaveLength(1);
    const [numberRenewal] = await renewalsOf(number.id);
    // A quarter: the explicit quarterly price (269,900 + 18% GST); seats: 3 x the monthly price.
    expect(numberRenewal).toMatchObject({ status: 'pending', provider_marker: false, amount_minor: String(318482) });
    expect((await renewalsOf(seat2.id))[0].amount_minor).toBe(String(2 * 176646));

    fake.addonOutcome = 'unknown';
    const sent = fake.created.length;
    const before = await seats();
    await Promise.all([chargeAddonRenewals(accountA, provider), chargeAddonRenewals(accountA, provider)]);
    const calls = fake.created.slice(sent).map((c) => c.reference).sort();
    expect(calls).toEqual([numberRenewal.id, (await renewalsOf(seat2.id))[0].id].sort());
    expect((await renewalsOf(number.id))[0]).toMatchObject({ status: 'pending', provider_marker: true, provider_addon_id: null });
    expect(await seats()).toBe(before);
    // Unclear stays unclear: a later run sends nothing.
    await chargeAddonRenewals(accountA, provider);
    expect(fake.created.length).toBe(sent + 2);

    // The provider has no such add-on an hour on: failed, nothing granted, admins told once.
    fake.found = { outcome: 'ok', value: null };
    await reconcilePendingAddons(accountA, provider, new Date(Date.now() + 2 * 3_600_000));
    await reconcilePendingAddons(accountA, provider, new Date(Date.now() + 2 * 3_600_000));
    expect((await renewalsOf(number.id))[0].status).toBe('failed');
    expect(await renewalNotices(accountA)).toEqual(expect.arrayContaining([`billing:addon_renewal_failed:${numberRenewal.id}`]));
    expect((await owner.query("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND dedupe_key=$2",
      [accountA, `billing:addon_renewal_failed:${numberRenewal.id}`])).rows[0].n).toBe(2); // owner + admin
    // Nothing in use is removed: the current period's add-ons stay active.
    expect((await rows(accountA)).find((r) => r.id === number.id)?.status).toBe('active');
    expect(await rows(accountB)).toEqual(bBefore);
    fake.addonOutcome = 'ok';
    fake.found = { outcome: 'unknown' };
    await owner.query("UPDATE add_ons SET status='failed' WHERE account_id=$1 AND status='pending'", [accountA]);
  });

  it('fails a rejected renewal with one notice and keeps what is in use', async () => {
    const [seat2] = await renewalsOf(seatRow);
    await owner.query("UPDATE add_ons SET status='failed' WHERE renews_add_on_id=$1", [seat2.id]);
    // A fresh renewal of the current seat row, rejected by the provider.
    await owner.query('DELETE FROM add_ons WHERE renews_add_on_id=$1', [seat2.id]);
    const prev = (await withTenant(agentCtx(accountA, ownerA), (tx) => readSubscription(tx, accountA), getWorkerPrisma()))!;
    const next = { ...prev, currentPeriodStart: prev.currentPeriodEnd, currentPeriodEnd: new Date(prev.currentPeriodEnd!.getTime() + 30 * DAY) };
    await withTenant(agentCtx(accountA, ownerA), (tx) => queueAddonRenewals(tx, accountA, prev, next), getWorkerPrisma());
    fake.addonOutcome = 'rejected';
    await chargeAddonRenewals(accountA, provider);
    await chargeAddonRenewals(accountA, provider);
    const [renewal] = await renewalsOf(seat2.id);
    expect(renewal.status).toBe('failed');
    expect(fake.created.filter((c) => c.reference === renewal.id)).toHaveLength(1);
    expect(await renewalNotices(accountA)).toContain(`billing:addon_renewal_failed:${renewal.id}`);
    expect((await rows(accountA)).find((r) => r.id === seat2.id)?.status).toBe('active');
    fake.addonOutcome = 'ok';
    await owner.query('DELETE FROM add_ons WHERE renews_add_on_id=$1', [seat2.id]);
  });

  it('cancelling keeps the add-on for its period and stops its renewal; an AI pack stops now', async () => {
    const [seat2] = await renewalsOf(seatRow);
    const before = await seats();
    await expect(cancelAddon(accountB, ownerB, seat2.id)).rejects.toMatchObject({ code: 'not_cancellable' });
    expect(await cancelAddon(accountA, adminA, seat2.id)).toBe('period_end');
    await expect(cancelAddon(accountA, adminA, seat2.id)).rejects.toMatchObject({ code: 'not_cancellable' });
    expect((await rows(accountA)).find((r) => r.id === seat2.id)).toMatchObject({ status: 'active', renews: false });
    expect(await seats()).toBe(before);

    const old = await period(accountA);
    await deliver('subscription.charged', fake.set(subA, 'active', old.current_period_end, new Date(old.current_period_end.getTime() + 30 * DAY)));
    expect(await renewalsOf(seat2.id)).toEqual([]);

    expect(await cancelAddon(accountA, adminA, aiRow)).toBe('now');
    expect((await rows(accountA)).find((r) => r.id === aiRow)).toMatchObject({ status: 'cancelled', renews: false });
  });

  it('renews nothing for a suspended or cancelled subscription, and only the renewing workspace', async () => {
    const old = await period(accountB);
    await owner.query("UPDATE account_subscriptions SET status='suspended', suspended_at=now() WHERE account_id=$1", [accountB]);
    await deliver('subscription.paused', fake.set(subB, 'paused', old.current_period_end, new Date(old.current_period_end.getTime() + 30 * DAY)));
    expect((await rows(accountB)).filter((r) => r.renews_add_on_id === bRow)).toEqual([]);
    await deliver('subscription.cancelled', fake.set(subB, 'cancelled', old.current_period_end, new Date(old.current_period_end.getTime() + 60 * DAY)));
    expect((await rows(accountB)).filter((r) => r.renews_add_on_id)).toEqual([]);
    // A queued renewal whose subscription can no longer be charged fails without a provider call.
    const sent = fake.created.length;
    await owner.query(`INSERT INTO add_ons(account_id, kind, quantity, status, amount_minor, currency, renews, renews_add_on_id, starts_at, ends_at)
      VALUES($1,'extra_seats',1,'pending',58882,'INR',true,$2, now() + interval '1 day', now() + interval '30 days')`, [accountB, bRow]);
    await chargeAddonRenewals(accountB, provider);
    expect(fake.created.length).toBe(sent);
    expect((await rows(accountB)).find((r) => r.renews_add_on_id === bRow)?.status).toBe('failed');
    expect(await renewalNotices(accountB)).toHaveLength(1);
    // A renewal can never point at another workspace's add-on, nor be an AI pack.
    await expect(owner.query(`INSERT INTO add_ons(account_id, kind, quantity, status, renews_add_on_id) VALUES($1,'extra_seats',1,'pending',$2)`, [accountB, aiRow]))
      .rejects.toThrow(/add_ons_renews_add_on_fkey/);
    await expect(owner.query(`INSERT INTO add_ons(account_id, kind, quantity, status, renews) VALUES($1,'ai_messages',1,'pending',true)`, [accountB]))
      .rejects.toThrow(/add_ons_renews_kind_check/);
  });
});
