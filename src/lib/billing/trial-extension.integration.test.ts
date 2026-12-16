// The 7-day no-card trial that becomes 14 days with a payment method, on PostgreSQL: checkout from a
// trial defers the first charge to day 14 from the trial's start (read from billing_trials, never
// from the request), after day 14 it charges now, authorising gives 'activated' and no "payment
// overdue", a cancel and re-checkout never moves day 14, and no workspace reads another's trial.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { upsertPlanPrices } from './prices';
import { saveBillingProfile } from './profile';
import type { BillingProvider, BillingSubscription, CreateSubscriptionArgs, ProviderResult, ProviderSubscriptionState } from './provider';
import { toSubscriptionStatus } from './provider';
import { getBillingOverview, handleBillingEventJob, recordBillingEvent, runLifecycleSweep, startCheckout } from './subscriptions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
Object.assign(process.env, {
  BILLING_RAZORPAY_KEY_ID: 'rzp_test_trialext', BILLING_RAZORPAY_KEY_SECRET: 'test-only', BILLING_RAZORPAY_WEBHOOK_SECRET: 'test-only',
  BILLING_SELLER_STATE_CODE: '29', BILLING_TRIAL_DAYS: '5',
});
// The defaults under test: 7 days without a card, 14 with one.
delete process.env.NEW_WORKSPACE_TRIAL_DAYS;
delete process.env.NEW_WORKSPACE_TRIAL_DAYS_WITH_PAYMENT;

const tag = randomUUID().slice(0, 6);
const plan = `te_${tag}`;
const ppMonth = `plan_TE${tag}`;
// early: checks out on day 3; late: on day 10 after the no-card trial ended; past: on day 15; none: never had a trial.
const early = randomUUID(), late = randomUUID(), past = randomUUID(), none = randomUUID();
const accounts = [early, late, past, none];
const owners = accounts.map(() => randomUUID());
const T0 = new Date('2095-02-01T10:00:00Z');
const DAY = 86_400_000;
const at = (days: number) => new Date(T0.getTime() + days * DAY);
let owner: pg.Client;
let seq = 0;

class FakeProvider implements BillingProvider {
  readonly name = 'razorpay' as const;
  subs = new Map<string, BillingSubscription>();
  created: CreateSubscriptionArgs[] = [];
  set(id: string, state: ProviderSubscriptionState, extra: Partial<BillingSubscription> = {}) {
    const sub = { ...this.subs.get(id)!, state, status: toSubscriptionStatus(state), ...extra };
    this.subs.set(id, sub);
    return sub;
  }
  async createCustomer() { return { outcome: 'ok' as const, value: { id: `cust_TE${tag}` } }; }
  async createSubscription(args: CreateSubscriptionArgs) {
    this.created.push(args);
    const id = `sub_TE${tag}${this.subs.size}`;
    const sub: BillingSubscription = { id, planId: args.planId, customerId: args.customerId, state: 'created', status: 'incomplete',
      currentStart: null, currentEnd: null, startAt: args.startAt ?? null, endedAt: null, shortUrl: `https://rzp.io/i/${id}`, hasScheduledChanges: false, notes: args.notes };
    this.subs.set(id, sub);
    return { outcome: 'ok' as const, value: sub };
  }
  async cancelSubscription(args: { id: string }) { return { outcome: 'ok' as const, value: this.set(args.id, 'cancelled') }; }
  async changePlan(args: { id: string }) { return { outcome: 'ok' as const, value: this.subs.get(args.id)! }; }
  async createAddon() { return { outcome: 'unknown' as const }; }
  async findAddon() { return { outcome: 'unknown' as const }; }
  async fetchSubscription(id: string): Promise<ProviderResult<BillingSubscription>> {
    const sub = this.subs.get(id);
    return sub ? { outcome: 'ok', value: sub } : { outcome: 'rejected', reason: 'not_found', httpStatus: 404 };
  }
  async findSubscription() { return { outcome: 'ok' as const, value: null }; }
  verifyWebhook() { return true; }
  parseWebhook() { return null; }
}
const provider = new FakeProvider();

async function deliver(type: string, sub: BillingSubscription, now: Date) {
  const eventId = `evt_TE${tag}_${++seq}`;
  await recordBillingEvent(eventId, {
    type, subscriptionId: sub.id, state: sub.state, planId: sub.planId, paymentId: null, invoiceId: null,
    amountMinor: null, currency: null, currentStart: sub.currentStart, currentEnd: sub.currentEnd, notes: sub.notes, createdAt: null,
  });
  const row = (await owner.query('SELECT id FROM billing_events WHERE event_id=$1', [eventId])).rows[0];
  await handleBillingEventJob({ eventId: row.id }, provider, now);
  return (await owner.query('SELECT error FROM billing_events WHERE id=$1', [row.id])).rows[0];
}

const sub = async (account: string) => (await owner.query('SELECT * FROM account_subscriptions WHERE account_id=$1', [account])).rows[0];
const noticeKinds = async (account: string) => (await owner.query(
  "SELECT DISTINCT split_part(dedupe_key, ':', 2) AS kind FROM notifications WHERE account_id=$1 AND type='billing' ORDER BY 1", [account])).rows.map((r) => r.kind);
const ctx = (i: number): TenantContext => ({ accountId: accounts[i], userId: owners[i], role: 'owner' });
const profile = { legalName: 'Trial Ext Co', gstin: null, addressLine1: '1 MG Road', addressLine2: null, city: 'Bengaluru', stateCode: '29',
  postalCode: '560001', country: 'IN', email: 'billing@trialext.example' };
const checkout = (i: number, now: Date, extra: Record<string, unknown> = {}) =>
  startCheckout({ accountId: accounts[i], userId: owners[i], plan, interval: 'month', ...extra } as Parameters<typeof startCheckout>[0], provider, now);
const lastCreated = () => provider.created[provider.created.length - 1];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('7-day trial, 14 with a payment method, on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    if ((await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`)[0].role !== 'bodhinox_app') throw new Error('Requires constrained app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Trial', 'test-only-hash' FROM unnest($1::uuid[]) x", [owners]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) SELECT a, 'Trial ext ' || a::text, o FROM unnest($1::uuid[], $2::uuid[]) AS t(a, o)", [accounts, owners]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) SELECT a, o, 'owner' FROM unnest($1::uuid[], $2::uuid[]) AS t(a, o)", [accounts, owners]);
    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'TE',904,'{}','{}')`, [plan]);
    await upsertPlanPrices([{ plan, interval: 'month', currency: 'INR', amountMinor: 100_000, provider: 'razorpay', providerPlanId: ppMonth, active: true }]);
    // No-card trials as billing_assign_initial_plan records them, all started at T0 for 7 days.
    await owner.query(`INSERT INTO billing_trials(user_id,account_id,plan_id,started_at,ends_at) SELECT o, a, 'pro', $3, $4
      FROM unnest($1::uuid[], $2::uuid[]) AS t(a, o)`, [[early, late, past], owners.slice(0, 3), T0, at(7)]);
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,trial_ends_at) SELECT a, 'pro', 'trialing', $2 FROM unnest($1::uuid[]) a`,
      [[early, late, past], at(7)]);
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active')`, [none]);
    for (let i = 0; i < accounts.length; i++) await withTenant(ctx(i), (tx) => saveBillingProfile(tx, accounts[i], profile));
  });

  afterAll(async () => {
    if (owner) {
      await owner.query("DELETE FROM jobs WHERE type='billing.email' AND tenant_id = ANY($1::uuid[])", [accounts]);
      await owner.query(`DELETE FROM jobs WHERE type='billing.event' AND dedupe_key IN
        (SELECT 'billing-event:' || id::text FROM billing_events WHERE event_id LIKE $1)`, [`evt_TE${tag}_%`]);
      await owner.query('DELETE FROM billing_events WHERE event_id LIKE $1', [`evt_TE${tag}_%`]);
      await owner.query('DELETE FROM billing_trials WHERE user_id = ANY($1::uuid[])', [owners]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [owners]);
      await owner.query('DELETE FROM plan_prices WHERE plan=$1', [plan]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('says during the no-card trial that a payment method extends it to day 14, and in the trial notice', async () => {
    const overview = await withTenant(ctx(0), (tx) => getBillingOverview(tx, early, true, at(2)));
    expect(overview.trialExtension).toEqual({ endsAt: at(14).toISOString(), days: 14 });
    await runLifecycleSweep(early, null, at(5));
    const body = (await owner.query("SELECT body FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'billing:trial_ending:%' LIMIT 1", [early])).rows[0].body;
    expect(body).toMatch(/extend your free trial to 14 days/);
  });

  it('defers the first charge to day 14 from the trial start, and authorising activates a trial until then', async () => {
    // Request input naming a start is ignored: the start comes from billing_trials only.
    const ready = await checkout(0, at(3), { startAt: at(60), startedAt: at(40), trialDays: 30 });
    expect(ready.state).toBe('ready');
    expect(lastCreated().startAt?.toISOString()).toBe(at(14).toISOString());
    expect(lastCreated().trialDays).toBeUndefined();
    const id = (ready as { subscriptionId: string }).subscriptionId;
    expect((await sub(early)).provider_subscription_id).toBeNull(); // nothing changes until the provider confirms

    const authed = provider.set(id, 'authenticated');
    expect(await deliver('subscription.authenticated', authed, at(3))).toEqual({ error: null });
    expect(await sub(early)).toMatchObject({ plan_id: plan, status: 'trialing', provider_subscription_id: id });
    expect(new Date((await sub(early)).trial_ends_at).toISOString()).toBe(at(14).toISOString());
    expect(await noticeKinds(early)).toEqual(['activated', 'trial_ending']);
    expect((await withTenant(ctx(0), (tx) => getBillingOverview(tx, early, true, at(3)))).trialExtension).toBeNull();
    // No "payment overdue" before the first charge is due.
    for (const day of [7, 10, 13]) await runLifecycleSweep(early, provider, at(day));
    expect((await sub(early)).status).toBe('trialing');
    expect(await noticeKinds(early)).not.toContain('grace_started');
  });

  it('a cancel before day 14 and a new checkout never move the first charge past day 14', async () => {
    const id = (await sub(early)).provider_subscription_id as string;
    expect(await deliver('subscription.cancelled', provider.set(id, 'cancelled'), at(8))).toEqual({ error: null });
    expect((await sub(early)).status).toBe('cancelled');
    await checkout(0, at(9));
    expect(lastCreated().startAt?.toISOString()).toBe(at(14).toISOString());
    expect(await owner.query('SELECT count(*)::int AS n FROM billing_trials WHERE account_id=$1', [early]).then((r) => r.rows[0].n)).toBe(1);
  });

  it('after the no-card trial ended (day 10, in grace) still defers to day 14 and replaces the grace row', async () => {
    await runLifecycleSweep(late, null, at(10));
    expect((await sub(late)).status).toBe('grace');
    const ready = await checkout(1, at(10));
    expect(lastCreated().startAt?.toISOString()).toBe(at(14).toISOString());
    const id = (ready as { subscriptionId: string }).subscriptionId;
    expect(await deliver('subscription.authenticated', provider.set(id, 'authenticated'), at(10))).toEqual({ error: null });
    expect(await sub(late)).toMatchObject({ plan_id: plan, status: 'trialing', provider_subscription_id: id, grace_ends_at: null });
    expect(await noticeKinds(late)).toContain('activated');
    expect(await noticeKinds(late)).not.toContain('grace_started');
  });

  it('after day 14 charges now, and a workspace that never had a trial gets no deferral from another\'s', async () => {
    await checkout(2, at(15));
    expect(lastCreated().startAt).toBeUndefined();
    expect(lastCreated().trialDays).toBe(0); // it had a no-card trial: no second trial at the provider
    expect((await withTenant(ctx(2), (tx) => getBillingOverview(tx, past, true, at(15)))).trialExtension).toBeNull();

    await checkout(3, at(3));
    expect(lastCreated().startAt).toBeUndefined();
    expect(lastCreated().trialDays).toBe(5); // BILLING_TRIAL_DAYS, unchanged for workspaces with no app trial
    expect((await withTenant(ctx(3), (tx) => getBillingOverview(tx, none, true, at(3)))).trialExtension).toBeNull();
  });

  it('reads only the caller\'s own trial, and no role can read or write billing_trials directly', async () => {
    const window = (i: number, account: string) => withTenant(ctx(i), (tx) => tx.$queryRaw<unknown[]>`SELECT * FROM billing_trial_window(${account}::uuid)`);
    expect(await window(3, none)).toEqual([]);
    expect(await window(3, early)).toEqual([]); // another workspace's trial, from a different tenant scope
    expect(await window(0, early)).toHaveLength(1);
    await expect(withTenant(ctx(3), (tx) => tx.$queryRaw`SELECT * FROM billing_trials`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(ctx(3), (tx) => tx.$executeRaw`UPDATE billing_trials SET started_at = now()`)).rejects.toThrow(/permission denied/);
  });
});
