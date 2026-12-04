// Billing phase B on PostgreSQL: a no-card trial ends through the lifecycle (notices once, grace,
// suspension, nothing deleted, inbound unaffected); checkout from a trial row gets no second
// provider trial; quarterly prices and subscriptions; the 80% notice for a count limit.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getEntitlements } from './entitlements';
import { gateLimit } from './limits';
import { listPlanPrices, upsertPlanPrices } from './prices';
import { saveBillingProfile } from './profile';
import type { BillingProvider, BillingSubscription, ProviderResult, ProviderSubscriptionState } from './provider';
import { toSubscriptionStatus } from './provider';
import { handleBillingEventJob, recordBillingEvent, requestPlanChange, runLifecycleSweep, startCheckout } from './subscriptions';
import { assertOutboundAllowed, WorkspaceSuspendedError } from './suspension';
import { usagePeriod } from './usage';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
Object.assign(process.env, {
  BILLING_RAZORPAY_KEY_ID: 'rzp_test_trial', BILLING_RAZORPAY_KEY_SECRET: 'test-only', BILLING_RAZORPAY_WEBHOOK_SECRET: 'test-only',
  BILLING_SELLER_STATE_CODE: '29', BILLING_TRIAL_DAYS: '7',
});

const tag = randomUUID().slice(0, 6);
const plan = `tq_${tag}`;
const [ppMonth, ppQuarter, ppYear] = ['M', 'Q', 'Y'].map((k) => `plan_TQ${k}${tag}`);
const trialAcct = randomUUID(), buyAcct = randomUUID(), freeAcct = randomUUID(), limitAcct = randomUUID();
const owners = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const T0 = new Date('2094-03-01T10:00:00Z');
const DAY = 86_400_000;
const at = (days: number) => new Date(T0.getTime() + days * DAY);
let owner: pg.Client;
let seq = 0;

class FakeProvider implements BillingProvider {
  readonly name = 'razorpay' as const;
  subs = new Map<string, BillingSubscription>();
  trialDays: number[] = [];
  calls: string[] = [];
  set(id: string, state: ProviderSubscriptionState, extra: Partial<BillingSubscription> = {}) {
    const sub = { ...this.subs.get(id)!, state, status: toSubscriptionStatus(state), ...extra };
    this.subs.set(id, sub);
    return sub;
  }
  async createCustomer() { return { outcome: 'ok' as const, value: { id: `cust_TQ${tag}` } }; }
  async createSubscription(args: { planId: string; customerId: string; trialDays?: number; notes: Record<string, string> }) {
    this.trialDays.push(args.trialDays ?? 0);
    const id = `sub_TQ${tag}${this.subs.size}`;
    const sub: BillingSubscription = { id, planId: args.planId, customerId: args.customerId, state: 'created', status: 'incomplete',
      currentStart: null, currentEnd: null, startAt: null, endedAt: null, shortUrl: `https://rzp.io/i/${id}`, hasScheduledChanges: false, notes: args.notes };
    this.subs.set(id, sub);
    return { outcome: 'ok' as const, value: sub };
  }
  async cancelSubscription(args: { id: string }) { return { outcome: 'ok' as const, value: this.set(args.id, 'cancelled') }; }
  async changePlan(args: { id: string; newPlanId: string; at: 'now' | 'period_end' }) {
    this.calls.push(`change:${args.at}`);
    return { outcome: 'ok' as const, value: this.set(args.id, 'active', { planId: args.newPlanId }) };
  }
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

async function deliver(type: string, sub: BillingSubscription, charge: { paymentId: string; amountMinor: number } | null, now: Date) {
  const eventId = `evt_TQ${tag}_${++seq}`;
  await recordBillingEvent(eventId, {
    type, subscriptionId: sub.id, state: sub.state, planId: sub.planId, paymentId: charge?.paymentId ?? null, invoiceId: null,
    amountMinor: charge?.amountMinor ?? null, currency: charge ? 'INR' : null, currentStart: sub.currentStart, currentEnd: sub.currentEnd, notes: sub.notes, createdAt: null,
  });
  const row = (await owner.query('SELECT id FROM billing_events WHERE event_id=$1', [eventId])).rows[0];
  await handleBillingEventJob({ eventId: row.id }, provider, now);
  return (await owner.query('SELECT error FROM billing_events WHERE id=$1', [row.id])).rows[0];
}

const sub = async (account: string) => (await owner.query('SELECT * FROM account_subscriptions WHERE account_id=$1', [account])).rows[0];
const billingNotices = async (account: string) => (await owner.query(
  "SELECT dedupe_key, count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='billing' GROUP BY dedupe_key ORDER BY 1", [account])).rows;
const ctx = (accountId: string, userId: string): TenantContext => ({ accountId, userId, role: 'owner' });
const profile = { legalName: 'Trial Co', gstin: null, addressLine1: '1 MG Road', addressLine2: null, city: 'Bengaluru', stateCode: '29',
  postalCode: '560001', country: 'IN', email: 'billing@trial.example' };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('billing phase B on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    if ((await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`)[0].role !== 'bodhinox_app') throw new Error('Requires constrained app credentials');
    const accounts = [trialAcct, buyAcct, freeAcct, limitAcct];
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Trial', 'test-only-hash' FROM unnest($1::uuid[]) x", [owners]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) SELECT a, 'Trial ' || a::text, o FROM unnest($1::uuid[], $2::uuid[]) AS t(a, o)", [accounts, owners]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) SELECT a, o, 'owner' FROM unnest($1::uuid[], $2::uuid[]) AS t(a, o)", [accounts, owners]);
    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'TQ',903,'{}','{"pipelines": 5}')`, [plan]);
    // No-card trials (as billing_assign_initial_plan writes them) and a workspace on the lowest plan.
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,trial_ends_at) VALUES($1,'pro','trialing',$3),($2,'pro','trialing',$4)`,
      [trialAcct, buyAcct, at(14), at(14)]);
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active'),($2,$3,'active')`, [freeAcct, limitAcct, plan]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query("DELETE FROM jobs WHERE type IN ('billing.email','billing.event') AND (tenant_id = ANY($1::uuid[]) OR tenant_id IS NULL)",
        [[trialAcct, buyAcct, freeAcct, limitAcct]]);
      await owner.query('DELETE FROM billing_events WHERE event_id LIKE $1', [`evt_TQ${tag}_%`]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[trialAcct, buyAcct, freeAcct, limitAcct]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [owners]);
      await owner.query('DELETE FROM plan_prices WHERE plan=$1', [plan]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('walks a no-card trial to grace then suspension, notifying once before and once at the end, deleting nothing', async () => {
    const me = ctx(trialAcct, owners[0]);
    const contact = await withTenant(me, async (tx) => (await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO contacts(user_id,phone) VALUES(${owners[0]}::uuid,'919800000001') RETURNING id`)[0].id);
    expect((await withTenant(me, (tx) => getEntitlements(tx, trialAcct))).planId).toBe('pro');
    await runLifecycleSweep(trialAcct, null, at(10));
    expect(await billingNotices(trialAcct)).toEqual([]);
    for (const day of [11.5, 12, 13]) await runLifecycleSweep(trialAcct, null, at(day));
    for (const day of [14, 15, 16.5]) await runLifecycleSweep(trialAcct, null, at(day));
    const end = at(14).toISOString().slice(0, 10);
    expect(await billingNotices(trialAcct)).toEqual([
      { dedupe_key: `billing:trial_ended:none:${end}`, n: 1 }, { dedupe_key: `billing:trial_ending:none:${end}`, n: 1 }]);
    expect((await owner.query("SELECT count(*)::int AS n FROM jobs WHERE type='billing.email' AND tenant_id=$1", [trialAcct])).rows[0].n).toBe(2);
    expect((await sub(trialAcct)).status).toBe('trialing'); // the 3-day allowance keeps the trial plan
    await assertOutboundAllowed(trialAcct);

    await runLifecycleSweep(trialAcct, null, at(17));
    expect(await sub(trialAcct)).toMatchObject({ status: 'grace', plan_id: 'pro', provider_subscription_id: null });
    expect(new Date((await sub(trialAcct)).grace_ends_at).getTime()).toBe(at(24).getTime());
    await assertOutboundAllowed(trialAcct);
    await runLifecycleSweep(trialAcct, null, at(22.5));
    await runLifecycleSweep(trialAcct, null, at(24));
    expect((await sub(trialAcct)).status).toBe('suspended');
    await expect(assertOutboundAllowed(trialAcct)).rejects.toBeInstanceOf(WorkspaceSuspendedError);
    expect((await withTenant(me, (tx) => getEntitlements(tx, trialAcct))).planId).toBe('free');
    const keys = (await billingNotices(trialAcct)).map((r) => r.dedupe_key.split(':')[1]);
    expect(keys).toEqual(expect.arrayContaining(['grace_ending', 'suspended']));
    expect(keys).not.toContain('grace_started'); // "payment overdue" is wrong for a trial with no payment
    // Nothing deleted, and what customers send in still lands (inbound is never gated).
    expect(await withTenant(me, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id FROM contacts WHERE id=${contact}::uuid`)).toHaveLength(1);
    await withTenant(me, (tx) => tx.$executeRaw`INSERT INTO contacts(user_id,phone) VALUES(${owners[0]}::uuid,'919800000002')`);
  });

  it('accepts quarterly prices and lists them month, quarter, year', async () => {
    await upsertPlanPrices([
      { plan, interval: 'year', currency: 'INR', amountMinor: 1_000_000, provider: 'razorpay', providerPlanId: ppYear, active: true },
      { plan, interval: 'quarter', currency: 'INR', amountMinor: 270_000, provider: 'razorpay', providerPlanId: ppQuarter, active: true },
      { plan, interval: 'month', currency: 'INR', amountMinor: 100_000, provider: 'razorpay', providerPlanId: ppMonth, active: true },
    ]);
    expect((await listPlanPrices()).filter((p) => p.plan === plan).map((p) => p.interval)).toEqual(['month', 'quarter', 'year']);
  });

  it('checks out from a trial row with no second provider trial, and bills a quarterly subscription', async () => {
    for (const [account, user] of [[buyAcct, owners[1]], [freeAcct, owners[2]]] as const)
      await withTenant(ctx(account, user), (tx) => saveBillingProfile(tx, account, profile));
    // A workspace that never had an app trial still gets BILLING_TRIAL_DAYS at the provider.
    await startCheckout({ accountId: freeAcct, userId: owners[2], plan, interval: 'month' }, provider, at(5));
    const checkout = await startCheckout({ accountId: buyAcct, userId: owners[1], plan, interval: 'quarter' }, provider, at(5));
    expect(provider.trialDays).toEqual([7, 0]);
    const id = (checkout as { subscriptionId: string }).subscriptionId;
    expect((await sub(buyAcct)).status).toBe('trialing'); // unchanged until the provider confirms

    const paid = provider.set(id, 'active', { currentStart: at(5), currentEnd: new Date('2094-06-06T10:00:00Z') });
    expect(await deliver('subscription.charged', paid, { paymentId: `pay_TQ${tag}`, amountMinor: 270_000 }, at(5))).toEqual({ error: null });
    expect(await sub(buyAcct)).toMatchObject({ plan_id: plan, status: 'active', interval: 'quarter', provider_subscription_id: id, trial_ends_at: null });
    expect(new Date((await sub(buyAcct)).current_period_end).toISOString()).toBe('2094-06-06T10:00:00.000Z');
    const invoice = (await owner.query('SELECT line_items FROM invoices WHERE account_id=$1', [buyAcct])).rows[0];
    expect(invoice.line_items[0].description).toBe('TQ plan (quarterly)');
    // Quarterly to yearly on the same plan is an upgrade, applied now.
    expect(await requestPlanChange({ accountId: buyAcct, userId: owners[1], plan, interval: 'year' }, provider, at(6))).toEqual({ state: 'done' });
    expect(provider.calls).toEqual(['change:now']);
    expect((await sub(buyAcct)).interval).toBe('year');
  });

  it('records the 80% notice once when a count gate lets an addition reach it, and 100% only on a refusal', async () => {
    const me = ctx(limitAcct, owners[3]);
    const gate = (count: number) => withTenant(me, (tx) => gateLimit(tx, limitAcct, 'pipelines', async () => count));
    await gate(2); // 3 of 5: nothing
    await gate(3); // 4 of 5: 80%
    await gate(3);
    await gate(4); // 5 of 5: still only the 80% row
    const rows = async () => (await owner.query('SELECT threshold, used_value FROM usage_notices WHERE account_id=$1 AND limit_key=$2 AND period=$3 ORDER BY threshold',
      [limitAcct, 'pipelines', usagePeriod()])).rows;
    expect(await rows()).toEqual([{ threshold: 80, used_value: '4' }]);
    expect(await billingNotices(limitAcct)).toEqual([{ dedupe_key: `billing:usage:pipelines:${usagePeriod()}:80`, n: 1 }]);
    await expect(gate(5)).rejects.toMatchObject({ status: 402 });
    expect((await rows()).map((r) => r.threshold)).toEqual([80, 100]);
  });
});
