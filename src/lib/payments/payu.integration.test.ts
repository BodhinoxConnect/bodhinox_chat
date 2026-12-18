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
import { createPaymentLinkRecord, PAYU_EVENT_JOB } from './links';
import { handlePayuEventJob } from './payu-events';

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

  it('switched off: the webhook is 404, a queued job changes nothing, and only Razorpay is resolved or swept', async () => {
    const order = await pricedOrder();
    const link = await payuLinkFor(order);
    const mihpayid = gatewayPays(link.reference_id);
    expect(await deliver(accountA, successFor(accountA, link.reference_id, mihpayid))).toBe(200);
    delete process.env.PAYU_ENABLED;
    expect(await deliver(accountA, successFor(accountA, link.reference_id, String(++mihpay)))).toBe(404);
    expect(await runPayuJobs()).toBe(1);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await one('SELECT status FROM payment_links WHERE id=$1', [link.id])).toEqual({ status: 'created' });
    expect(await count("SELECT count(*) AS n FROM webhook_receipts WHERE provider='payu' AND payload->>'accountId'=$1 AND status<>'processed'", [accountA])).toBe(0);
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
    // On again: reconciling (as the sweep does) picks the paid link up.
    const { reconcilePaymentLink } = await import('./links');
    expect((await reconcilePaymentLink(accountA, link.id)).link.status).toBe('paid');
  });
});
