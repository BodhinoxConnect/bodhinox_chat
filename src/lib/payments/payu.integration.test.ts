import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';

// PayU payment links on PostgreSQL (v1.5-h). PayU's client functions are the only fake: the webhook route, receipts,
// jobs, rows, RLS, constraints, column grants and settlement are real.
const h = vi.hoisted(() => {
  type Link = { id: string; shortUrl: string; status: string; amountMinor: number; amountPaidMinor: number; currency: string; referenceId: string; expireBy: null;
    payments: { paymentId: string; amountMinor: number; status: string }[] };
  const links = new Map<string, Link>();
  return {
    links,
    create: vi.fn(async (_s: unknown, args: { referenceId: string; amountMinor: number; currency: string }) => {
      const link: Link = { id: args.referenceId, shortUrl: `https://u.payu.in/${args.referenceId.slice(-8)}`, status: 'created', amountMinor: args.amountMinor,
        amountPaidMinor: 0, currency: args.currency, referenceId: args.referenceId, expireBy: null, payments: [] };
      links.set(link.id, link);
      return { outcome: 'created' as const, link };
    }),
    fetch: vi.fn(async (_s: unknown, invoice: string) => {
      const link = links.get(invoice);
      if (!link) throw new Error('not found');
      return structuredClone(link);
    }),
    fetchByReference: vi.fn(async (_s: unknown, reference: string) => links.get(reference) ?? null),
    cancel: vi.fn(async (_s: unknown, invoice: string) => {
      const link = links.get(invoice)!;
      link.status = 'cancelled';
      return structuredClone(link);
    }),
  };
});
vi.mock('@/lib/payments/payu', async (orig) => ({
  ...(await orig<typeof import('./payu')>()),
  createPayuLink: h.create,
  fetchPayuLink: h.fetch,
  fetchPayuLinkByReference: h.fetchByReference,
  cancelPayuLink: h.cancel,
}));

import { POST as webhook } from '@/app/api/payments/payu/webhook/[accountId]/route';
import { encrypt } from '@/lib/whatsapp/encryption';
import { connectedLinkProviders, resolveLinkProvider, savePaymentProvider, savePayuProvider, setDefaultLinkProvider } from './providers';
import { cancelPaymentLinkRecord, createPaymentLinkRecord, PAYU_EVENT_JOB, reconcilePaymentLink } from './links';
import { handleFailedPaymentJob } from './payment-failed';
import { handlePayuEventJob } from './payu-events';
import { listPaymentExceptions, resolvePaymentException } from './exceptions';
import { PayuError } from './payu';
import { runReconcileSweep } from './reconcile-sweep';
import { cancelAndRefund } from '@/lib/commerce/order-lifecycle';
import { onlinePaymentReady } from '@/lib/commerce/store-settings';
import { paidBookingReady } from '@/lib/appointments/booking';
import { readWorkspaceCapabilities } from '@/lib/flows/capabilities';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), adminB = randomUUID();
const contactA = randomUUID();
const asAdminA = { accountId: accountA, userId: adminA, role: 'admin' as const };
const asAdminB = { accountId: accountB, userId: adminB, role: 'admin' as const };
const KEY = { [accountA]: 'PayuKeyA01', [accountB]: 'PayuKeyB01' };
const SALT = { [accountA]: 'test-salt-a-only', [accountB]: 'test-salt-b-only' };
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let convA = '';
let mihpay = Number(seed) * 1000;

const one = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[]) => Number((await owner.query(sql, params)).rows[0].n);

async function pricedOrder(): Promise<string> {
  return (await one(`INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,total_minor,tax_inclusive,priced_at,status)
    VALUES($1,'manual',$2,$3,'INR',10000,10000,true,now(),'awaiting_payment') RETURNING id`, [accountA, contactA, convA])).id as string;
}
async function payuLinkFor(orderId: string) {
  const { link } = await createPaymentLinkRecord({
    accountId: accountA, actor: { kind: 'bot' }, amountMinor: 10000, currency: 'INR', orderId, referenceId: `co_${randomUUID().replace(/-/g, '')}`,
    expireBy: new Date(Date.now() + 20 * 60_000),
  });
  return { ...link, reference_id: (await one('SELECT reference_id FROM payment_links WHERE id=$1', [link.id])).reference_id as string };
}
/** PayU records a captured payment against the link; returns its mihpayid. */
function gatewayPays(reference: string, amountMinor = 10000): string {
  const link = h.links.get(reference)!;
  const id = String(++mihpay);
  link.payments.push({ paymentId: `payu_${id}`, amountMinor, status: 'captured' });
  link.amountPaidMinor += amountMinor;
  link.status = link.amountPaidMinor >= link.amountMinor ? 'paid' : 'partially_paid';
  return id;
}
function signedForm(accountId: string, p: Record<string, string>, salt = SALT[accountId]): string {
  const params: Record<string, string> = { key: KEY[accountId], productinfo: 'Payment', firstname: 'Test Buyer', email: 'buyer@example.com', phone: '9800000001', ...p };
  const udfs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => params[`udf${n}`] ?? '');
  const input = [salt, params.status, ...udfs, params.email, params.firstname, params.productinfo, params.amount, params.txnid, params.key].join('|');
  return new URLSearchParams({ ...params, hash: createHash('sha512').update(input).digest('hex') }).toString();
}
async function deliver(accountId: string, raw: string): Promise<number> {
  const res = await webhook(new Request(`http://localhost/api/payments/payu/webhook/${accountId}`, {
    method: 'POST', body: raw, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }), { params: Promise.resolve({ accountId }) });
  return res.status;
}
const successFor = (accountId: string, reference: string, mihpayid: string, amount = '100.00') =>
  signedForm(accountId, { mihpayid, status: 'success', unmappedstatus: 'captured', txnid: `t${mihpayid}`, amount, udf1: reference });
async function takePayuJobs(accountId = accountA): Promise<Record<string, unknown>[]> {
  return (await owner.query('DELETE FROM jobs WHERE tenant_id=$1 AND type=$2 RETURNING payload', [accountId, PAYU_EVENT_JOB])).rows.map((r) => r.payload);
}
const runPayuJob = (payload: Record<string, unknown>, accountId = accountA) =>
  withJobScope({ accountId, role: 'owner' }, () => handlePayuEventJob(accountId, payload));
const linkStatus = async (id: string) => (await one('SELECT status FROM payment_links WHERE id=$1', [id])).status as string;
const openExceptions = async (kind: string, linkId: string) =>
  count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND kind=$2 AND subject_key=$3 AND status='open'", [accountA, kind, `link:${linkId}`]);
async function runPayuJobs(accountId = accountA): Promise<number> {
  const jobs = (await owner.query('DELETE FROM jobs WHERE tenant_id=$1 AND type=$2 RETURNING payload', [accountId, PAYU_EVENT_JOB])).rows;
  for (const job of jobs) await withJobScope({ accountId, role: 'owner' }, () => handlePayuEventJob(accountId, job.payload));
  return jobs.length;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('PayU payment links on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'PayU test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, adminB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'PayU A',$2),($3,'PayU B',$4)", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'admin')", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer',$4)", [contactA, accountA, adminA, `+9197${seed}`]);
    convA = (await one("INSERT INTO conversations(account_id,user_id,contact_id,status) VALUES($1,$2,$3,'open') RETURNING id", [accountA, adminA, contactA])).id;
    process.env.PAYU_ENABLED = 'true';
    for (const [ctx, accountId] of [[asAdminA, accountA], [asAdminB, accountB]] as const) {
      await withTenant(ctx, (tx) => savePayuProvider(tx, accountId, { merchantKey: KEY[accountId], salt: SALT[accountId], merchantId: '8800001',
        clientId: `test-client-${accountId.slice(0, 4)}`, clientSecret: 'test-client-secret', mode: 'test' }));
    }
  });
  beforeEach(() => { vi.clearAllMocks(); process.env.PAYU_ENABLED = 'true'; });
  afterEach(() => { process.env.PAYU_ENABLED = 'true'; });
  afterAll(async () => {
    delete process.env.PAYU_ENABLED;
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query("DELETE FROM webhook_receipts WHERE provider='payu' AND payload->>'accountId' = ANY($1::text[])", [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('constraints: payu is a provider and a payment source, one default per workspace, a PayU payment needs a payu_ id', async () => {
    await expect(owner.query("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'stripe','test','k','x')", [accountA]))
      .rejects.toThrow(/check/);
    // A PayU row without its OAuth client is refused.
    await expect(owner.query("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'payu','test','KeyX','x')", [randomUUID()]))
      .rejects.toThrow();
    await owner.query("UPDATE payment_providers SET is_default=true WHERE account_id=$1 AND provider='payu'", [accountA]);
    await owner.query("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'razorpay','test','rzp_test_PayuInteg01',$2)", [accountA, encrypt('test-only')]);
    await expect(owner.query("UPDATE payment_providers SET is_default=true WHERE account_id=$1 AND provider='razorpay'", [accountA])).rejects.toThrow(/payment_providers_default_key/);
    await owner.query("DELETE FROM payment_providers WHERE account_id=$1 AND provider='razorpay'", [accountA]);
    await owner.query("UPDATE payment_providers SET is_default=false WHERE account_id=$1", [accountA]);
    const bad = (source: string, id: string | null) => owner.query(`INSERT INTO customer_payments(account_id,source,provider_payment_id,amount_minor,currency,status)
      VALUES($1,$2,$3,100,'INR','captured')`, [accountA, source, id]);
    await expect(bad('payu', null)).rejects.toThrow(/check/);
    await expect(bad('payu', 'payu_12x')).rejects.toThrow(/check/);
    await expect(bad('offline', 'payu_123')).rejects.toThrow(/check/);
    const notValid = await owner.query(`SELECT conname FROM pg_constraint WHERE conrelid IN ('payment_providers'::regclass,'payment_links'::regclass,'customer_payments'::regclass)
      AND NOT convalidated`);
    expect(notValid.rows).toEqual([]);
  });

  it('column grants: the app role reads the merchant id and default flag, never a salt or client secret', async () => {
    const rows = await withTenant(asAdminA, (tx) => tx.$queryRaw<{ merchant_id: string; client_id: string; is_default: boolean }[]>`
      SELECT merchant_id, client_id, is_default FROM payment_providers WHERE account_id=${accountA}::uuid AND provider='payu'`);
    expect(rows).toEqual([{ merchant_id: '8800001', client_id: `test-client-${accountA.slice(0, 4)}`, is_default: false }]);
    for (const column of ['client_secret_enc', 'key_secret_enc']) {
      await expect(withTenant(asAdminA, (tx) => tx.$queryRawUnsafe(`SELECT ${column} FROM payment_providers WHERE account_id=$1::uuid`, accountA))).rejects.toThrow(/permission denied/);
    }
    // RLS: A's admin sees nothing of B's provider row.
    const others = await withTenant(asAdminA, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM payment_providers WHERE account_id=${accountB}::uuid`);
    expect(others).toEqual([]);
    const stored = await one("SELECT key_secret_enc, client_secret_enc FROM payment_providers WHERE account_id=$1 AND provider='payu'", [accountA]);
    expect(JSON.stringify(stored)).not.toContain(SALT[accountA]);
    expect(JSON.stringify(stored)).not.toContain('test-client-secret');
  });

  it('cuts the description of a link with item lines to PayU\'s 255 characters, the same again on a retry', async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ name: `${i} ${'x'.repeat(70)}`, quantity: 1, unit_amount_minor: 2000 }));
    const create = (extra: object) => createPaymentLinkRecord({ accountId: accountA, actor: { kind: 'bot' }, amountMinor: 10000, currency: 'INR',
      referenceId: `co_${randomUUID().replace(/-/g, '')}`, ...extra });
    h.create.mockResolvedValueOnce({ outcome: 'unknown' } as never);
    const { link, outcome } = await create({ items, description: 'Order 7' });
    expect(outcome).toBe('unknown');
    await reconcilePaymentLink(accountA, link.id);
    await create({ description: 'd'.repeat(300) });
    const [first, again, plain] = h.create.mock.calls.map((call) => (call as unknown as [unknown, { description: string }])[1].description);
    expect(first).toMatch(/^Order 7: 1 \u00d7 0 x+, .*\u2026$/);
    expect(first).toHaveLength(255);
    expect(again).toBe(first);
    expect(plain).toBe('d'.repeat(300)); // without lines: sent as it was typed, as before
  });

  it('creates a PayU link durably and settles one captured payment once, however often the webhook comes', async () => {
    expect(await resolveLinkProvider(accountA)).toBe('payu');
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    expect(await one('SELECT provider,status,provider_link_id FROM payment_links WHERE id=$1', [link.id])).toEqual({ provider: 'payu', status: 'created', provider_link_id: link.reference_id });
    expect(h.create).toHaveBeenCalledTimes(1);
    const mihpayid = gatewayPays(link.reference_id);

    // The same delivery three times and concurrently: one receipt, one job.
    const raw = successFor(accountA, link.reference_id, mihpayid);
    expect(await Promise.all([deliver(accountA, raw), deliver(accountA, raw), deliver(accountA, raw)])).toEqual([200, 200, 200]);
    expect(await runPayuJobs()).toBe(1);
    expect(await deliver(accountA, raw)).toBe(200);
    expect(await runPayuJobs()).toBe(0);

    expect(await count('SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order])).toBe(1);
    expect(await one('SELECT source,provider_payment_id,settlement,status FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order]))
      .toEqual({ source: 'payu', provider_payment_id: `payu_${mihpayid}`, settlement: 'settled', status: 'captured' });
    expect(await one('SELECT status FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'paid' });
    expect(await one('SELECT status,amount_paid_minor::int AS paid FROM orders WHERE id=$1', [order])).toEqual({ status: 'paid', paid: 10000 });
    const receipts = (await owner.query("SELECT payload FROM webhook_receipts WHERE provider='payu' AND payload->>'accountId'=$1", [accountA])).rows;
    expect(JSON.stringify(receipts)).not.toMatch(/example\.com|9800000001|Test Buyer/);
  });

  it('a failure delivery, or a forged amount, changes nothing: only PayU\'s own fetch can mark paid', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    // A failure for this link: reconciled, still open.
    const failed = signedForm(accountA, { mihpayid: String(++mihpay), status: 'failure', unmappedstatus: 'failed', txnid: 'tfail', amount: '100.00', udf1: link.reference_id });
    expect(await deliver(accountA, failed)).toBe(200);
    await runPayuJobs();
    // A "success" claiming the full amount while PayU only holds a smaller capture.
    gatewayPays(link.reference_id, 4000);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, String(++mihpay)))).toBe(200);
    await runPayuJobs();
    expect(await one('SELECT status FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'partially_paid' });
    expect(await one('SELECT status FROM orders WHERE id=$1', [order])).toEqual({ status: 'awaiting_payment' });
    expect(await count("SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2 AND settlement='settled'", [accountA, order])).toBe(0);
  });

  it('backlog 348: failures of one link give one payment.failed, and none while the switch is off', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    const failure = () => signedForm(accountA, { mihpayid: String(++mihpay), status: 'failure', unmappedstatus: 'failed', txnid: 'tfail348', amount: '100.00', udf1: link.reference_id });
    const checks = async () => (await owner.query("DELETE FROM jobs WHERE tenant_id=$1 AND type='payments.failed_check' RETURNING payload", [accountA])).rows;
    expect(await deliver(accountA, failure())).toBe(200);
    expect(await checks()).toEqual([]);
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    const events = async () => (await owner.query("SELECT data->>'source' AS source, data->>'order_id' AS order_id FROM domain_events WHERE type='payment.failed' AND subject_id=$1", [link.id])).rows;
    const attempt = { paymentId: `payu_${++mihpay}`, amountMinor: 10000, status: 'other' };
    h.links.get(link.reference_id)!.payments.push(attempt);
    for (let i = 0; i < 2; i++) expect(await deliver(accountA, failure())).toBe(200);
    await runPayuJobs();
    const results: string[] = [];
    for (const { payload } of await checks()) results.push(await withJobScope({ accountId: accountA, role: 'owner' }, () => handleFailedPaymentJob(accountA, payload)));
    // The customer tried again and that attempt is still under way: looked at again later, then recorded once it failed too.
    expect([results, (await events()).length]).toEqual([['pending', 'pending'], 0]);
    attempt.status = 'failed';
    results.length = 0;
    for (const { payload } of await checks()) results.push(await withJobScope({ accountId: accountA, role: 'owner' }, () => handleFailedPaymentJob(accountA, payload)));
    expect(results).toEqual(['recorded', 'already_recorded']);
    expect(await events()).toEqual([{ source: 'payu', order_id: order }]);
    vi.unstubAllEnvs();
  });

  it('tenancy: B\'s salt or path never reaches A; a paid reference with no PayU row is held for review, never credited', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    const mihpayid = gatewayPays(link.reference_id);
    // A's payload signed with B's salt on A's path, and A's signed payload on B's path: refused.
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid).replace(/hash=[^&]+/, `hash=${'0'.repeat(128)}`))).toBe(401);
    expect(await deliver(accountB, successFor(accountA, link.reference_id, mihpayid))).toBe(401);
    // B's own valid delivery naming A's reference: B has no such link, so an unmatched exception opens in B only.
    expect(await deliver(accountB, successFor(accountB, link.reference_id, mihpayid))).toBe(200);
    expect(await runPayuJobs(accountB)).toBe(1);
    expect(await one('SELECT status FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'created' });
    expect(await count('SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND subject_key LIKE 'link:payu_%'", [accountB])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND subject_key LIKE 'link:payu_%'", [accountA])).toBe(0);
    expect(h.fetch.mock.calls.every(([secrets]) => (secrets as { merchantKey: string }).merchantKey === KEY[accountA])).toBe(true);
  });

  it('switched off: the webhook is 404, a queued job changes nothing and retries, and only Razorpay is resolved or swept', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    const mihpayid = gatewayPays(link.reference_id);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid))).toBe(200);
    delete process.env.PAYU_ENABLED;
    expect(await deliver(accountA, successFor(accountA, link.reference_id, String(++mihpay)))).toBe(404);
    const queued = await takePayuJobs();
    expect(queued).toHaveLength(1);
    // The job throws (so it retries) and the receipt stays unprocessed: never marked done unread.
    await expect(runPayuJob(queued[0])).rejects.toThrow(/switched off/);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await one('SELECT status FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'created' });
    expect(await count("SELECT count(*) AS n FROM webhook_receipts WHERE provider='payu' AND payload->>'accountId'=$1 AND status<>'processed'", [accountA])).toBe(1);
    expect(await connectedLinkProviders(accountA)).toEqual([]);
    await expect(resolveLinkProvider(accountA)).rejects.toMatchObject({ reason: 'not_connected' });
    // Razorpay connected alongside: it is the provider, whatever the default says.
    await withTenant(asAdminA, async (tx) => {
      await savePaymentProvider(tx, accountA, { keyId: 'rzp_test_PayuInteg02', keySecret: 'test-only-secret', webhookSecret: 'test-only-hook' });
    });
    process.env.PAYU_ENABLED = 'true';
    await withTenant(asAdminA, (tx) => setDefaultLinkProvider(tx, accountA, 'payu'));
    delete process.env.PAYU_ENABLED;
    expect(await resolveLinkProvider(accountA)).toBe('razorpay');
    await owner.query("DELETE FROM payment_providers WHERE account_id=$1 AND provider='razorpay'", [accountA]);
    process.env.PAYU_ENABLED = 'true';
    // On again: the retried job reads the receipt and settles the paid link once; reconciling (as the sweep does) agrees.
    await runPayuJob(queued[0]);
    expect(await count("SELECT count(*) AS n FROM webhook_receipts WHERE provider='payu' AND payload->>'accountId'=$1 AND status<>'processed'", [accountA])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND payment_link_id=$2 AND settlement='settled'", [accountA, link.id])).toBe(1);
    const { reconcilePaymentLink } = await import('./links');
    expect((await reconcilePaymentLink(accountA, link.id)).link.status).toBe('paid');
  });
  // ---------------------------------------------------------------- durability, ordering and late payments

  it('durability: an unknown create is never re-created blind; a definite not-found re-creates exactly once, even under two reconciles', async () => {
    const order = await pricedOrder();
    h.create.mockResolvedValueOnce({ outcome: 'unknown' } as never);
    const link = await payuLinkFor(order);
    expect(await linkStatus(link.id)).toBe('unknown');
    // The replay lookup fails: nothing is created again.
    h.fetchByReference.mockRejectedValueOnce(new PayuError('unknown', 404));
    await expect(reconcilePaymentLink(accountA, link.id)).rejects.toMatchObject({ code: 'provider_unreachable' });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(await linkStatus(link.id)).toBe('unknown');
    // PayU definitely has none: two concurrent reconciles make one create between them.
    const results = await Promise.allSettled([reconcilePaymentLink(accountA, link.id), reconcilePaymentLink(accountA, link.id)]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(await one('SELECT status,provider_link_id FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'created', provider_link_id: link.reference_id });
    // Once it exists, a further reconcile reads it and creates nothing.
    await reconcilePaymentLink(accountA, link.id);
    expect(h.create).toHaveBeenCalledTimes(2);
  });

  it('ordering: a success while the row is still creating retries as busy, then settles once', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    await owner.query("UPDATE payment_links SET status='creating' WHERE id=$1", [link.id]);
    const mihpayid = gatewayPays(link.reference_id);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid))).toBe(200);
    const [job] = await takePayuJobs();
    await expect(runPayuJob(job)).rejects.toMatchObject({ code: 'busy' });
    expect(await count('SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order])).toBe(0);
    // The create finishes; the retried job settles, and a further retry changes nothing.
    await owner.query("UPDATE payment_links SET status='created' WHERE id=$1", [link.id]);
    await runPayuJob(job);
    await runPayuJob(job);
    expect(await count("SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2 AND settlement='settled'", [accountA, order])).toBe(1);
    expect(await one('SELECT status FROM orders WHERE id=$1', [order])).toEqual({ status: 'paid' });
  });

  it('a PayU payment on a link we hold as cancelled is settled once; a success PayU cannot show is surfaced', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    await cancelPaymentLinkRecord(accountA, link.id);
    expect(await linkStatus(link.id)).toBe('cancelled');
    // The customer paid during the cancel: PayU holds a captured payment on the link.
    const mihpayid = gatewayPays(link.reference_id);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid))).toBe(200);
    expect(await runPayuJobs()).toBe(1);
    expect(await linkStatus(link.id)).toBe('paid');
    expect(await one('SELECT source,provider_payment_id,settlement FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order]))
      .toEqual({ source: 'payu', provider_payment_id: `payu_${mihpayid}`, settlement: 'settled' });
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid))).toBe(200);
    await runPayuJobs();
    expect(await count('SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND order_id=$2', [accountA, order])).toBe(1);

    // An expired link with a "success" PayU's own read does not show: an exception, never a quiet done.
    const other = await payuLinkFor(await pricedOrder());
    await owner.query("UPDATE payment_links SET status='expired' WHERE id=$1", [other.id]);
    expect(await deliver(accountA, successFor(accountA, other.reference_id, String(++mihpay)))).toBe(200);
    await runPayuJobs();
    expect(await linkStatus(other.id)).toBe('expired');
    expect(await openExceptions('payment_unmatched', other.id)).toBe(1);

    // A create we marked failed (no PayU link id) that PayU reports paid: surfaced as unverified, never dropped.
    const failed = await payuLinkFor(await pricedOrder());
    await owner.query("UPDATE payment_links SET status='failed', provider_link_id=NULL WHERE id=$1", [failed.id]);
    expect(await deliver(accountA, successFor(accountA, failed.reference_id, String(++mihpay)))).toBe(200);
    expect(await runPayuJobs()).toBe(1);
    expect(await linkStatus(failed.id)).toBe('failed');
    expect(await count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND kind='payment_unmatched' AND subject_key=$2 AND detail='late_payment_unverified' AND status='open'",
      [accountA, `link:${failed.id}`])).toBe(1);
  });

  it('a PayU cancel that does not take is an error, and a refused cancel reads the truth instead', async () => {
    const link = await payuLinkFor(await pricedOrder());
    // PayU answers but the link stays active.
    h.cancel.mockImplementationOnce(async (_s: unknown, invoice: string) => structuredClone(h.links.get(invoice)!));
    await expect(cancelPaymentLinkRecord(accountA, link.id)).rejects.toMatchObject({ code: 'provider_unreachable' });
    expect(await linkStatus(link.id)).toBe('created');
    // PayU refuses because the link was paid meanwhile: recorded as paid, never cancelled.
    gatewayPays(link.reference_id);
    h.cancel.mockRejectedValueOnce(new PayuError('invalid_request', 400));
    await expect(cancelPaymentLinkRecord(accountA, link.id)).rejects.toMatchObject({ code: 'not_cancellable' });
    expect(await linkStatus(link.id)).toBe('paid');
  });

  it('amount_mismatch and merchant_changed open exceptions for PayU instead of crediting', async () => {
    const over = await payuLinkFor(await pricedOrder());
    gatewayPays(over.reference_id, 12000);
    expect(await deliver(accountA, successFor(accountA, over.reference_id, String(mihpay)))).toBe(200);
    await runPayuJobs();
    expect(await count("SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND payment_link_id=$2 AND settlement='settled'", [accountA, over.id])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND kind='amount_mismatch' AND payment_link_id=$2", [accountA, over.id])).toBe(1);

    const moved = await payuLinkFor(await pricedOrder());
    await owner.query("UPDATE payment_links SET provider_key_id='PayuKeyZ99' WHERE id=$1", [moved.id]);
    gatewayPays(moved.reference_id);
    expect(await deliver(accountA, successFor(accountA, moved.reference_id, String(mihpay)))).toBe(200);
    await runPayuJobs();
    expect(await count('SELECT count(*) AS n FROM customer_payments WHERE account_id=$1 AND payment_link_id=$2', [accountA, moved.id])).toBe(0);
    expect(await openExceptions('merchant_changed', moved.id)).toBe(1);
  });

  it('a non-INR link is refused before any row is stored when only PayU is connected', async () => {
    const before = await count('SELECT count(*) AS n FROM payment_links WHERE account_id=$1', [accountA]);
    await expect(createPaymentLinkRecord({
      accountId: accountA, actor: { kind: 'bot' }, amountMinor: 10000, currency: 'USD', referenceId: `co_${randomUUID().replace(/-/g, '')}`,
      expireBy: new Date(Date.now() + 20 * 60_000),
    })).rejects.toMatchObject({ code: 'currency_unsupported', status: 400 });
    expect(h.create).not.toHaveBeenCalled();
    expect(await count('SELECT count(*) AS n FROM payment_links WHERE account_id=$1', [accountA])).toBe(before);
  });

  it('a held PayU payment closes once an admin records the PayU dashboard refund: audited, and the order leaves payment review', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    gatewayPays(link.reference_id, 12000);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, String(mihpay), '120.00'))).toBe(200);
    await runPayuJobs();
    const exc = await one("SELECT id::text AS id, payment_id::text AS payment_id FROM payment_exceptions WHERE account_id=$1 AND kind='amount_mismatch' AND payment_link_id=$2",
      [accountA, link.id]);
    expect(exc.payment_id).toBeTruthy();
    await owner.query("UPDATE orders SET status='payment_review' WHERE id=$1", [order]);
    const views = await withTenant(asAdminA, (tx) => listPaymentExceptions(tx, accountA, { status: 'open', orderId: order }));
    expect(views.map((v) => v.allowed_resolutions)).toEqual([['refunded_outside']]);
    // Razorpay's in-app refund can never happen for PayU, and only an admin may record one.
    await expect(resolvePaymentException(asAdminA, exc.id, 'refunded')).rejects.toMatchObject({ code: 'invalid_resolution' });
    await expect(resolvePaymentException({ ...asAdminA, role: 'agent' }, exc.id, 'refunded_outside')).rejects.toThrow();
    // Another workspace's admin cannot reach it.
    await expect(resolvePaymentException(asAdminB, exc.id, 'refunded_outside')).rejects.toMatchObject({ code: 'not_found' });

    await resolvePaymentException(asAdminA, exc.id, 'refunded_outside');
    expect(await one('SELECT status,resolution,resolved_by::text AS by FROM payment_exceptions WHERE id=$1', [exc.id]))
      .toEqual({ status: 'resolved', resolution: 'refunded', by: adminA });
    expect((await owner.query('SELECT source,status,amount_minor::int AS amount,requested_by::text AS by FROM customer_refunds WHERE account_id=$1 AND payment_id=$2',
      [accountA, exc.payment_id])).rows).toEqual([{ source: 'external', status: 'processed', amount: 12000, by: adminA }]);
    expect(await one('SELECT refunded_minor::int AS r FROM customer_payments WHERE id=$1', [exc.payment_id])).toEqual({ r: 12000 });
    expect(await one('SELECT status FROM orders WHERE id=$1', [order])).toEqual({ status: 'cancelled' });
    expect(await one("SELECT user_id::text AS by, metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.payment_exception_resolved' AND resource_id=$2",
      [accountA, exc.id])).toEqual({ by: adminA, metadata: { kind: 'amount_mismatch', resolution: 'refunded_outside', payment_id: exc.payment_id, refunded_minor: 12000 } });
    // Recorded once: a second try is refused and adds no refund.
    await expect(resolvePaymentException(asAdminA, exc.id, 'refunded_outside')).rejects.toMatchObject({ code: 'not_open' });
    expect(await count('SELECT count(*) AS n FROM customer_refunds WHERE account_id=$1 AND payment_id=$2', [accountA, exc.payment_id])).toBe(1);
  });

  it('cancelling an order paid through PayU takes the refunded-outside path: nothing is sent to a gateway', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, gatewayPays(link.reference_id)))).toBe(200);
    await runPayuJobs();
    expect(await one('SELECT status FROM orders WHERE id=$1', [order])).toEqual({ status: 'paid' });
    await expect(cancelAndRefund(asAdminA, order)).rejects.toMatchObject({ code: 'offline_payment' });
    expect(await cancelAndRefund(asAdminA, order, { refundedOutside: true })).toEqual({ refundIds: [], refundedOutside: true });
    expect((await owner.query('SELECT source,status FROM customer_refunds WHERE account_id=$1 AND order_id=$2', [accountA, order])).rows)
      .toEqual([{ source: 'external', status: 'processed' }]);
    expect(await one('SELECT status FROM orders WHERE id=$1', [order])).toEqual({ status: 'cancelled' });
  });

  it('the sweep reads PayU links only while switched on, and skips refunds and WhatsApp Pay without Razorpay', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    await owner.query("UPDATE payment_links SET expires_at=now() - interval '10 minutes' WHERE id=$1", [link.id]);
    h.links.get(link.reference_id)!.status = 'expired';
    // A Razorpay-style refund in an unclear state: never looked at without a Razorpay connection.
    const payment = (await one(`INSERT INTO customer_payments(account_id,source,provider_payment_id,order_id,amount_minor,currency,status,captured_at,settlement)
      VALUES($1,'razorpay',$2,$3,100,'INR','captured',now(),'settled') RETURNING id`, [accountA, `pay_Sweep${seed}`, order])).id;
    await owner.query(`INSERT INTO customer_refunds(account_id,payment_id,order_id,source,amount_minor,currency,reason_code,status)
      VALUES($1,$2,$3,'bodhinox',100,'INR','other','unknown')`, [accountA, payment, order]);

    delete process.env.PAYU_ENABLED;
    expect(await runReconcileSweep(accountA)).toEqual({ links: 0, refunds: 0, requests: 0, failures: 0 });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await linkStatus(link.id)).toBe('created');

    process.env.PAYU_ENABLED = 'true';
    const summary = await runReconcileSweep(accountA);
    expect(summary).toMatchObject({ refunds: 0, requests: 0 });
    expect(h.fetch.mock.calls.some(([, invoice]) => invoice === link.reference_id)).toBe(true);
    expect(await linkStatus(link.id)).toBe('expired');
    expect(await one('SELECT status FROM customer_refunds WHERE payment_id=$1', [payment])).toEqual({ status: 'unknown' });
    await owner.query('DELETE FROM customer_payments WHERE id=$1', [payment]);
  });

  it('readiness: with only PayU connected and the switch off, checkout, paid booking and flow payments are off', async () => {
    delete process.env.PAYU_ENABLED;
    await withTenant(asAdminA, async (tx) => {
      expect(await onlinePaymentReady(tx, accountA)).toBe(false);
      expect(await paidBookingReady(tx, accountA)).toBe(false);
      expect((await readWorkspaceCapabilities(tx, accountA, {})).payments).toBe(false);
    });
    process.env.PAYU_ENABLED = 'true';
    await withTenant(asAdminA, async (tx) => {
      expect(await onlinePaymentReady(tx, accountA)).toBe(true);
      expect((await readWorkspaceCapabilities(tx, accountA, { PAYU_ENABLED: 'true' })).payments).toBe(true);
    });
  });

  it('setDefaultLinkProvider in A never changes B, and A cannot set B\'s default', async () => {
    await withTenant(asAdminA, (tx) => setDefaultLinkProvider(tx, accountA, 'payu'));
    expect(await one("SELECT is_default FROM payment_providers WHERE account_id=$1 AND provider='payu'", [accountB])).toEqual({ is_default: false });
    await expect(withTenant(asAdminA, (tx) => setDefaultLinkProvider(tx, accountB, 'payu'))).rejects.toMatchObject({ reason: 'not_connected' });
    expect(await one("SELECT is_default FROM payment_providers WHERE account_id=$1 AND provider='payu'", [accountB])).toEqual({ is_default: false });
  });
});
