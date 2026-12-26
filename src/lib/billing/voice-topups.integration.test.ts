// ca3-a: a top-up of the calling balance on a real PostgreSQL, from the order to the invoice. Only Razorpay's HTTP answers are fake: the
// client, the signature check, the webhook route, the job and the constrained roles are real. The price of 600 paise is invented.
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

const SECRET = 'test-only-topups';
Object.assign(process.env, { BILLING_RAZORPAY_KEY_ID: 'rzp_test_topups', BILLING_RAZORPAY_KEY_SECRET: 'test-only', BILLING_RAZORPAY_WEBHOOK_SECRET: SECRET });

type Payment = { id: string; status: string; amount: number; amount_refunded: number; currency: string };
const h = vi.hoisted(() => ({ requests: [] as { path: string; body: Record<string, unknown> | null }[], next: 'ok', orders: 0, tag: '', payments: new Map<string, unknown[]>() }));
vi.mock('@/lib/billing/razorpay-billing', async (original) => {
  const real = await original<typeof import('./razorpay-billing')>();
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fakeFetch = async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.razorpay.com/v1', '');
    h.requests.push({ path, body: init.body ? JSON.parse(init.body as string) : null });
    if (h.next === 'lost') throw new TypeError('network');
    if (h.next === 'refused') return answer(400, { error: { description: 'no' } });
    if (path === '/orders') return answer(200, { id: `order_T${h.tag}${++h.orders}` });
    const order = /^\/orders\/(order_\w+)\/payments$/.exec(path)?.[1];
    if (!order) throw new Error('unexpected request');
    return answer(200, { items: h.payments.get(order) ?? [] });
  };
  return { ...real, getBillingProvider: () => (real.billingConfigured() ? new real.RazorpayBilling(real.billingConfig()!, fakeFetch as unknown as typeof fetch) : null) };
});

import { POST as webhook } from '@/app/api/billing/webhook/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { financialYear, formatInvoiceNumber } from './invoice-number';
import { saveBillingProfile } from './profile';
import { checkTopupWithRazorpay, creditTopup, runVoiceTopupJob, startTopup, VOICE_TOPUP_JOB } from './voice-topups';

const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}
const tag = randomUUID().slice(0, 8);
h.tag = tag;
const STAFF = `topup-${tag}@example.invalid`;
const accounts: string[] = [], users: string[] = [], printed: string[] = [];
let owner: pg.Pool, seq = 0;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const PROFILE = { legalName: 'Topup Clinic', gstin: null, addressLine1: '1 MG Road', addressLine2: null, city: 'Bengaluru', stateCode: '29', postalCode: '560001', country: 'IN', email: 'clinic@example.invalid' };

async function workspace(profile: Partial<typeof PROFILE> | null = {}) {
  const accountId = randomUUID(), userId = randomUUID();
  accounts.push(accountId); users.push(userId);
  await all("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Topup test','test-only-hash')", [userId, `${userId}@example.invalid`]);
  await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Topup test',$2)", [accountId, userId]);
  await all("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
  if (profile) await withTenant({ accountId, userId, role: 'owner' }, (tx) => saveBillingProfile(tx, accountId, { ...PROFILE, ...profile }));
  return { accountId, userId };
}
/** A workspace with one order of 500 rupees, 590 with GST. */
async function ordered() {
  const member = await workspace();
  return { ...member, ...(await startTopup(member, 500)) };
}
const CREDIT = 50_000, CHARGE = 59_000;
const paid = (over: Partial<Payment> = {}): Payment => ({ id: `pay_T${tag}${++seq}`, status: 'captured', amount: CHARGE, amount_refunded: 0, currency: 'INR', ...over });

async function deliver(type: string, orderId: string, payment: Payment, extra: Record<string, unknown> = {}, over: { eventId?: string; notes?: unknown } = {}) {
  const raw = JSON.stringify({ event: type, payload: { payment: { entity: { ...payment, order_id: orderId, email: 'buyer@example.invalid', notes: over.notes ?? [] } }, ...extra } });
  return (await webhook(new Request('http://localhost/api/billing/webhook', { method: 'POST', body: raw, headers: {
    'x-razorpay-signature': createHmac('sha256', SECRET).update(raw).digest('hex'), 'x-razorpay-event-id': over.eventId ?? `evt_T${tag}_${++seq}` } }))).status;
}
/** Takes the queued event jobs (not the later looks) and runs them, all at once, each `times` times. */
async function work(accountId: string, times = 1) {
  const jobs = await all("DELETE FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload ? 'eventId' RETURNING payload", [accountId, VOICE_TOPUP_JOB]);
  await Promise.all(jobs.flatMap(({ payload }) => Array.from({ length: times }, () => runVoiceTopupJob(accountId, payload))));
  return jobs.length;
}
const pay = async (o: { accountId: string; orderId: string }, payment: Payment) => { expect(await deliver('payment.captured', o.orderId, payment)).toBe(200); await work(o.accountId); };
const look = (o: { accountId: string; topupId: string }, last = false) => runVoiceTopupJob(o.accountId, { topupId: o.topupId, last });

const balance = async (id: string) => Number((await all('SELECT balance_paise FROM voice_wallets WHERE account_id=$1', [id]))[0]?.balance_paise ?? 0);
const status = async (topupId: string) => (await all('SELECT status FROM voice_topups WHERE id=$1', [topupId]))[0]?.status;
const items = async (id: string) => (await all('SELECT kind, source_ref AS ref FROM billing_reconciliation_items WHERE account_id=$1 ORDER BY kind, source_ref', [id])).map((r) => `${r.kind} ${r.ref}`);
const invoices = (id: string) => all('SELECT provider_payment_id AS payment, subtotal_minor::int AS subtotal, (cgst_minor+sgst_minor+igst_minor)::int AS tax, total_minor::int AS total, line_items FROM invoices WHERE account_id=$1', [id]);
const events = async (id: string) => Number((await all('SELECT count(*) AS n FROM billing_events WHERE account_id=$1', [id]))[0].n);
const refusal = (promise: Promise<unknown>) => promise.then(() => 'accepted', (e: { code?: string }) => e.code ?? String(e));
const staffRefund = (id: string, topupId: string, paise: number) =>
  all("SELECT crm_platform_voice_wallet_entry($1,'refund',$2,$3,$4,$5,'Written by a database test')", [id, paise, topupId, randomUUID(), STAFF]);
/** A call's charge, written as the settling does. */
const spend = (id: string, paise: number) => all("INSERT INTO voice_wallet_ledger(account_id,kind,amount_paise,entry_key,call_id,seconds,paise_per_minute) VALUES($1,'call',$2,'call:' || $3::text,$3::uuid,60,600)",
  [id, -paise, randomUUID()]);

describe.skipIf(!db)('Top-ups of the calling balance on PostgreSQL (ca3-a)', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: db!.owner, max: 4 });
    await all("INSERT INTO voice_rate_cards(item,paise,valid_from,created_by_email) VALUES('pstn_minute',600,now() - interval '1 minute',$1)", [STAFF]);
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { printed.push(args.map(String).join(' ')); });
  });
  beforeEach(() => {
    for (const [key, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', BILLING_SELLER_STATE_CODE: '29' })) vi.stubEnv(key, value);
    Object.assign(h, { next: 'ok', requests: [] });
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    try {
      await all('DELETE FROM billing_reconciliation_items WHERE account_id=ANY($1::uuid[]) OR source_ref LIKE $2 OR source_ref=ANY($1::text[])', [accounts, `%_T${tag}%`]);
      await all('DELETE FROM billing_events WHERE event_id LIKE $1', [`evt_T${tag}_%`]);
      // What a purge leaves behind would be due work for the schedulers of other tests.
      for (const table of ['workspace_purges', 'purged_invoices']) await all(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [accounts]);
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await all('DELETE FROM voice_rate_cards WHERE created_by_email=$1', [STAFF]);
    } finally {
      await owner.end();
      await disconnectDatabases();
    }
  });

  describe('the order', () => {
    it('asks for the amount with GST under our own id, queues three later looks, and credits nothing', async () => {
      const o = await ordered();
      expect(o).toMatchObject({ amountMinor: CHARGE, keyId: 'rzp_test_topups', prefill: { name: 'Topup Clinic', email: 'clinic@example.invalid' } });
      const notes = { kind: 'bodhinox_voice_topup', topup_id: o.topupId, account_id: o.accountId };
      expect(o.notes).toEqual(notes);
      expect(h.requests).toEqual([{ path: '/orders', body: { amount: CHARGE, currency: 'INR', receipt: o.topupId, notes } }]);
      expect(await all('SELECT credit_paise::int AS credit, charge_paise::int AS charge, status, provider_order_id AS "order", created_by FROM voice_topups WHERE id=$1', [o.topupId]))
        .toEqual([{ credit: CREDIT, charge: CHARGE, status: 'created', order: o.orderId, created_by: o.userId }]);
      expect(await all("SELECT round(extract(epoch FROM run_at - now()) / 3600)::int AS hours, (payload->>'last')::boolean AS last FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY run_at", [o.accountId, VOICE_TOPUP_JOB]))
        .toEqual([{ hours: 1, last: false }, { hours: 24, last: false }, { hours: 96, last: true }]);
      await deliver('payment.captured', o.orderId, paid());
      // Losing one of these jobs is money that never arrives: the looks and the event all get the long budget.
      expect(await all('SELECT DISTINCT max_attempts FROM jobs WHERE tenant_id=$1 AND type=$2', [o.accountId, VOICE_TOPUP_JOB])).toEqual([{ max_attempts: 8 }]);
      expect(await balance(o.accountId)).toBe(0);
    });

    it('is refused, with nothing stored and Razorpay not asked, when the money could not be used or invoiced', async () => {
      const member = await workspace(), none = await workspace(null), abroad = await workspace({ country: 'US', stateCode: null as unknown as string });
      const closing = await workspace(), demo = await workspace(), suspended = await workspace();
      await all('UPDATE accounts SET is_demo = true WHERE id = $1', [demo.accountId]);
      await all("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'Written by a test')", [suspended.accountId]);
      await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now() + interval '30 days')", [closing.accountId]);
      expect(await refusal(startTopup(member, 99))).toBe('invalid_amount');
      expect(await refusal(startTopup(none, 500))).toBe('profile_required');
      expect(await refusal(startTopup(abroad, 500))).toBe('outside_india');
      expect(await refusal(startTopup(closing, 500))).toBe('workspace_closing');
      expect(await refusal(startTopup(demo, 500))).toBe('demo_workspace');
      expect(await refusal(startTopup(suspended, 500))).toBe('workspace_suspended');
      vi.stubEnv('VOICE_WALLET_ENABLED', '');
      expect(await refusal(startTopup(member, 500))).toBe('not_found');
      vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
      vi.stubEnv('BILLING_SELLER_STATE_CODE', '');
      expect(await refusal(startTopup(member, 500))).toBe('not_configured');
      vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
      const later = "UPDATE voice_rate_cards SET valid_from = valid_from + $2::interval WHERE created_by_email=$1";
      const others = Number((await all("SELECT count(*) AS n FROM voice_rate_cards WHERE created_by_email<>$1 AND valid_from<=now()", [STAFF]))[0].n);
      await all(later, [STAFF, '1 day']);
      try {
        if (!others) expect(await refusal(startTopup(member, 500))).toBe('not_found');
      } finally {
        await all(later, [STAFF, '-1 day']);
      }
      expect(h.requests).toEqual([]);
      expect(await all('SELECT 1 FROM voice_topups WHERE account_id=ANY($1::uuid[])', [[member, none, abroad, closing].map((m) => m.accountId)])).toEqual([]);
    });

    it('fails when Razorpay refuses or its answer is lost, is never sent twice, and a new one can be started', async () => {
      const member = await workspace();
      for (const [next, code] of [['lost', 'provider_unavailable'], ['refused', 'provider_rejected']]) {
        h.next = next;
        expect(await refusal(startTopup(member, 500))).toBe(code);
      }
      expect(h.requests).toHaveLength(2);
      expect(await all('SELECT DISTINCT status, provider_order_id FROM voice_topups WHERE account_id=$1', [member.accountId])).toEqual([{ status: 'failed', provider_order_id: null }]);
      h.next = 'ok';
      expect((await startTopup(member, 500)).orderId).toMatch(/^order_/);
    });
  });

  describe('the credit', () => {
    it('comes once, with one invoice and one notice, from a repeated webhook, two workers and the staff check at the same time', async () => {
      const o = await ordered(), payment = paid(), eventId = `evt_T${tag}_same`;
      h.payments.set(o.orderId, [payment]);
      expect(await Promise.all([1, 2, 3].map(() => deliver('payment.captured', o.orderId, payment, {}, { eventId })))).toEqual([200, 200, 200]);
      expect(await deliver('payment.captured', o.orderId, payment)).toBe(200);
      expect(await events(o.accountId)).toBe(2);
      expect(await balance(o.accountId)).toBe(0);
      const [ran, checked] = await Promise.all([work(o.accountId, 2), checkTopupWithRazorpay(o.accountId, o.topupId)]);
      expect(ran).toBe(2);
      expect(['credited', 'already_credited']).toContain(checked.result);
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'already_credited', secondPayments: [] });
      expect(await balance(o.accountId)).toBe(CREDIT);
      expect(await all('SELECT kind, amount_paise::int AS paise, topup_id FROM voice_wallet_ledger WHERE account_id=$1', [o.accountId])).toEqual([{ kind: 'topup', paise: CREDIT, topup_id: o.topupId }]);
      expect(await invoices(o.accountId)).toEqual([{ payment: payment.id, subtotal: CREDIT, tax: CHARGE - CREDIT, total: CHARGE,
        line_items: [{ description: 'AI calling balance', sac: '998314', quantity: 1, amount_minor: CREDIT }] }]);
      expect(await all("SELECT 1 FROM notifications WHERE account_id=$1 AND type='billing'", [o.accountId])).toHaveLength(1);
      expect(await status(o.topupId)).toBe('paid');
      expect(await items(o.accountId)).toEqual([]);
      expect(await all('SELECT 1 FROM billing_events WHERE account_id=$1 AND processed_at IS NULL', [o.accountId])).toEqual([]);
      expect(JSON.stringify(await all('SELECT payload FROM billing_events WHERE account_id=$1', [o.accountId]))).not.toContain('buyer@');
    });

    it('is refused for a wrong amount, a wrong currency and money already paid back; the right payment still counts', async () => {
      const o = await ordered();
      const wrong = [paid({ amount: CHARGE - 1 }), paid({ amount: CHARGE + 1 }), paid({ currency: 'USD' }), paid({ amount_refunded: 100 })];
      for (const payment of wrong) await pay(o, payment);
      expect(await balance(o.accountId)).toBe(0);
      expect(await items(o.accountId)).toEqual(wrong.map((p) => `topup_amount ${p.id}`).sort());
      // What was expected is in rupees, also beside a payment in another currency.
      for (const { detail } of await all('SELECT detail FROM billing_reconciliation_items WHERE account_id=$1', [o.accountId])) {
        expect(detail).toMatchObject({ expected_paise: CHARGE });
        expect(detail).not.toHaveProperty('expected_minor');
      }
      await pay(o, paid());
      expect(await balance(o.accountId)).toBe(CREDIT);
    });

    it('is not given when the refund was reported before a late or repeated event of the payment, whichever job runs first', async () => {
      const o = await ordered(), payment = paid(), p = await ordered(), both = paid(), partly = await ordered(), some = paid();
      const refunded = (order: { orderId: string }, of: Payment, total: number, n: string) =>
        deliver('refund.processed', order.orderId, { ...of, amount_refunded: total }, { refund: { entity: { id: `rfnd_T${tag}${n}`, amount: total } } });
      expect(await refunded(o, payment, CHARGE, 'a')).toBe(200);
      await work(o.accountId);
      // Sent for the first time long ago, so it still says that nothing was refunded.
      await pay(o, payment);
      expect([await status(o.topupId), await balance(o.accountId)]).toEqual(['created', 0]);
      expect(await items(o.accountId)).toContain(`topup_amount ${payment.id}`);
      expect((await all("SELECT (detail->>'refunded_minor')::int AS paise FROM billing_reconciliation_items WHERE kind='topup_amount' AND source_ref=$1", [payment.id]))[0].paise).toBe(CHARGE);
      // Both events are stored before either job runs.
      await deliver('payment.captured', p.orderId, both);
      await refunded(p, both, CHARGE, 'b');
      expect(await work(p.accountId, 2)).toBe(2);
      expect(await balance(p.accountId)).toBe(0);
      expect(await invoices(p.accountId)).toEqual([]);
      // The highest total counts, also when a smaller one is reported last. A refund of another payment changes nothing.
      await refunded(partly, some, 300, 'c');
      await refunded(partly, some, 100, 'd');
      await pay(partly, some);
      expect((await all("SELECT (detail->>'refunded_minor')::int AS paise FROM billing_reconciliation_items WHERE kind='topup_amount' AND source_ref=$1", [some.id]))[0].paise).toBe(300);
      await pay(partly, paid());
      expect(await balance(partly.accountId)).toBe(CREDIT);
    });

    it('and a refund reported while the credit is being written ends with no credit or with an item for staff', async () => {
      const o = await ordered(), payment = paid(), db2 = await owner.connect();
      const refund = () => deliver('refund.processed', o.orderId, { ...payment, amount_refunded: CHARGE }, { refund: { entity: { id: `rfnd_T${tag}e`, amount: CHARGE } } });
      try {
        await deliver('payment.captured', o.orderId, payment);
        await db2.query('BEGIN');
        await db2.query('SELECT 1 FROM voice_topups WHERE id=$1 FOR UPDATE', [o.topupId]);
        const crediting = work(o.accountId);
        await vi.waitFor(async () => expect((await all("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).length).toBeGreaterThan(0), { timeout: 4_000, interval: 20 });
        // Stored while the credit waits for the top-up: it is seen after the wait.
        expect(await refund()).toBe(200);
        await db2.query('COMMIT');
        await crediting;
      } finally {
        await db2.query('ROLLBACK');
        db2.release();
      }
      expect(await balance(o.accountId)).toBe(0);
      // The other order: the credit is there first, and the refund's own job tells staff.
      const later = await ordered(), first = paid();
      await pay(later, first);
      await deliver('refund.processed', later.orderId, { ...first, amount_refunded: CHARGE }, { refund: { entity: { id: `rfnd_T${tag}f`, amount: CHARGE } } });
      await work(later.accountId);
      expect([await balance(later.accountId), await items(later.accountId)]).toEqual([CREDIT, [`topup_refund_unrecorded rfnd_T${tag}f`]]);
    });

    it('is not given for a second payment of the same order', async () => {
      const o = await ordered(), second = paid();
      await pay(o, paid());
      await pay(o, second);
      expect(await balance(o.accountId)).toBe(CREDIT);
      expect(await items(o.accountId)).toEqual([`topup_second_payment ${second.id}`]);
      expect(await invoices(o.accountId)).toHaveLength(1);
    });

    it('comes late too: after the order expired, with the switches off, and while the workspace is closing', async () => {
      const o = await ordered();
      await look(o, true);
      expect(await status(o.topupId)).toBe('expired');
      await all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now(),now() + interval '30 days')", [o.accountId]);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      vi.stubEnv('VOICE_WALLET_ENABLED', '');
      await pay(o, paid());
      expect([await status(o.topupId), await balance(o.accountId)]).toEqual(['paid', CREDIT]);
    });

    it('never comes from another workspace: its id does not reach this top-up', async () => {
      const o = await ordered(), other = await workspace();
      expect(await creditTopup(other.accountId, o.topupId, { id: paid().id, amountMinor: CHARGE, refundedMinor: 0, currency: 'INR' })).toBe('unknown_topup');
      expect(await refusal(checkTopupWithRazorpay(other.accountId, o.topupId))).toBe('unknown_topup');
      expect([await status(o.topupId), await balance(o.accountId), await balance(other.accountId)]).toEqual(['created', 0, 0]);
    });

    it('stays when the invoice cannot be issued: no seller state, a buyer who moved, or an error of the database', async () => {
      const noSeller = await ordered(), first = paid();
      vi.stubEnv('BILLING_SELLER_STATE_CODE', '');
      await pay(noSeller, first);
      vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
      const moved = await ordered(), second = paid();
      await withTenant({ accountId: moved.accountId, userId: moved.userId, role: 'owner' }, (tx) => saveBillingProfile(tx, moved.accountId, { ...PROFILE, country: 'US', stateCode: null }));
      await pay(moved, second);
      const broken = await ordered(), third = paid(), blocker = await workspace();
      // Another invoice already has the next number, so this one breaks a constraint in the middle of the transaction.
      const fy = financialYear(new Date());
      const next = Number((await all('SELECT last_value FROM invoice_sequences WHERE financial_year=$1', [fy]))[0]?.last_value ?? 0) + 1;
      await all(`INSERT INTO invoices(account_id,number,provider,provider_payment_id,currency,subtotal_minor,cgst_minor,sgst_minor,igst_minor,total_minor,line_items,status,issued_at)
        VALUES($1,$2,'razorpay',$3,'INR',100,0,0,0,100,'[]','issued',now())`, [blocker.accountId, formatInvoiceNumber(fy, next), paid().id]);
      try {
        await pay(broken, third);
      } finally {
        await all('DELETE FROM invoices WHERE account_id=$1', [blocker.accountId]);
      }
      for (const [o, payment] of [[noSeller, first], [moved, second], [broken, third]] as const) {
        expect([await status(o.topupId), await balance(o.accountId)]).toEqual(['paid', CREDIT]);
        expect(await invoices(o.accountId)).toEqual([]);
        expect(await items(o.accountId)).toEqual([`invoice_unissued ${payment.id}`]);
      }
    });
  });

  describe('an order we do not know', () => {
    it('of a subscription payment stores nothing', async () => {
      const payment = paid(), eventId = `evt_T${tag}_sub`;
      expect(await deliver('payment.captured', `order_Sub${tag}`, payment, {}, { eventId })).toBe(200);
      expect(await all('SELECT 1 FROM billing_events WHERE event_id=$1', [eventId])).toEqual([]);
      expect(await all('SELECT 1 FROM billing_reconciliation_items WHERE source_ref=$1', [payment.id])).toEqual([]);
    });

    it('with our mark goes to staff once, without a credit; its refund does not', async () => {
      const payment = paid(), topupId = randomUUID(), notes = { kind: 'bodhinox_voice_topup', topup_id: topupId };
      for (let i = 0; i < 2; i++) expect(await deliver('payment.captured', `order_Gone${tag}`, payment, {}, { notes })).toBe(200);
      expect(await deliver('refund.processed', `order_Gone${tag}`, payment, { refund: { entity: { id: `rfnd_T${tag}0` } } }, { notes })).toBe(200);
      expect(await all("SELECT kind, account_id, detail->'hint'->>'topupId' AS topup FROM billing_reconciliation_items WHERE source_ref=$1", [payment.id])).toEqual([{ kind: 'topup_unknown', account_id: null, topup: topupId }]);
    });
  });

  describe('a webhook that never comes', () => {
    it('our look tells staff and credits nothing; the staff check credits', async () => {
      const o = await ordered(), payment = paid();
      h.payments.set(o.orderId, [{ ...payment, id: `${payment.id}f`, status: 'failed' }, payment]);
      await look(o);
      await look(o, true);
      expect([await status(o.topupId), await balance(o.accountId)]).toEqual(['created', 0]);
      expect(await items(o.accountId)).toEqual([`topup_not_credited ${payment.id}`]);
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'credited', secondPayments: [] });
      expect(await balance(o.accountId)).toBe(CREDIT);
      expect(await invoices(o.accountId)).toHaveLength(1);
    });

    it('a second or wrong payment is found by the look as well', async () => {
      const o = await ordered(), first = paid(), second = paid(), p = await ordered(), wrong = paid({ amount: 1 });
      await pay(o, first);
      h.payments.set(o.orderId, [first, second]);
      h.payments.set(p.orderId, [wrong]);
      await look(o);
      await look(p);
      expect([await items(o.accountId), await items(p.accountId)]).toEqual([[`topup_second_payment ${second.id}`], [`topup_amount ${wrong.id}`]]);
      expect(await checkTopupWithRazorpay(p.accountId, p.topupId)).toEqual({ result: 'topup_amount', secondPayments: [] });
      expect([await balance(o.accountId), await balance(p.accountId)]).toEqual([CREDIT, 0]);
    });

    it('the staff check names every other completed payment of a paid order, also when it adds the first one itself', async () => {
      const o = await ordered(), first = paid(), second = paid(), odd = paid({ amount: 1 });
      // Neither an authorised payment nor one refunded in full is a completed payment.
      h.payments.set(o.orderId, [paid({ status: 'authorized' }), paid({ status: 'refunded', amount_refunded: CHARGE })]);
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'not_paid', secondPayments: [] });
      h.payments.set(o.orderId, [odd, first, second]);
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'credited', secondPayments: [odd.id, second.id] });
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'already_credited', secondPayments: [odd.id, second.id] });
      // The payment that counted was refunded in full at Razorpay: only the second one is still completed there.
      h.payments.set(o.orderId, [{ ...first, status: 'refunded', amount_refunded: CHARGE }, second]);
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'topup_second_payment', secondPayments: [second.id] });
      expect(await balance(o.accountId)).toBe(CREDIT);
      expect(await items(o.accountId)).toEqual(expect.arrayContaining([`topup_second_payment ${second.id}`]));
    });

    it('unpaid ends as expired only at the last look, and an unclear answer of Razorpay changes nothing', async () => {
      const o = await ordered();
      h.next = 'lost';
      expect(await refusal(look(o, true))).toBe('provider_unavailable');
      expect(await refusal(checkTopupWithRazorpay(o.accountId, o.topupId))).toBe('provider_unavailable');
      h.next = 'ok';
      await look(o);
      expect(await status(o.topupId)).toBe('created');
      expect(await checkTopupWithRazorpay(o.accountId, o.topupId)).toEqual({ result: 'not_paid', secondPayments: [] });
      await look(o, true);
      expect(await status(o.topupId)).toBe('expired');
    });

    it('a top-up that stopped before its order was stored ends as failed, without asking Razorpay', async () => {
      const o = await ordered();
      await all('UPDATE voice_topups SET provider_order_id=NULL WHERE id=$1', [o.topupId]);
      h.requests = [];
      await look(o);
      expect(await status(o.topupId)).toBe('failed');
      expect(h.requests).toEqual([]);
    });
  });

  it('a refund at Razorpay goes to staff only when it is more than the balance gave, with GST', async () => {
    const o = await ordered(), payment = paid(), second = paid();
    const refunded = async (p: Payment, total: number, n: number) => {
      expect(await deliver('refund.processed', o.orderId, { ...p, amount_refunded: total }, { refund: { entity: { id: `rfnd_T${tag}${n}`, amount: total } } })).toBe(200);
      await work(o.accountId);
    };
    await pay(o, payment);
    await staffRefund(o.accountId, o.topupId, 10_000);
    await refunded(payment, 11_800, 1);
    expect(await items(o.accountId)).toEqual([]);
    await refunded(payment, 11_801, 2);
    expect(await items(o.accountId)).toEqual([`topup_refund_unrecorded rfnd_T${tag}2`]);
    // A second payment was never credited: paying it back needs nobody.
    await pay(o, second);
    await refunded(second, CHARGE, 3);
    expect(await items(o.accountId)).toEqual([`topup_refund_unrecorded rfnd_T${tag}2`, `topup_second_payment ${second.id}`]);
    expect(await balance(o.accountId)).toBe(CREDIT - 10_000);
  });

  it('a full refund already made at Razorpay has a way out when part of the balance is free credit', async () => {
    const o = { ...await workspace() }, topup = await startTopup(o, 1000), payment = paid({ amount: 118_000 });
    await pay({ ...o, ...topup }, payment);
    const take = (kind: string, paise: number, topupId: string | null = null) => all(
      'SELECT crm_platform_voice_wallet_entry($1,$2,$3,$4,$5,$6,$7) AS r', [o.accountId, kind, paise, topupId, randomUUID(), STAFF, 'Written by a database test']);
    await take('credit', 50_000);
    await spend(o.accountId, 30_000);
    const tell = () => deliver('refund.processed', topup.orderId, { ...payment, amount_refunded: 118_000 }, { refund: { entity: { id: `rfnd_T${tag}way`, amount: 118_000 } } });
    expect(await tell()).toBe(200);
    await work(o.accountId);
    expect(await items(o.accountId)).toEqual([`topup_refund_unrecorded rfnd_T${tag}way`]);
    // As the texts say: refund what is possible, take the rest as paid money, resolve the item.
    const message = (promise: Promise<unknown>) => promise.then(() => 'accepted', (error: Error) => error.message);
    expect(await message(take('refund', 100_000, topup.topupId))).toBe('wallet_refund_free_credit');
    expect((await take('refund', 70_000, topup.topupId))[0].r.left_paise).toBe(30_000);
    expect(await message(take('refund', 100, topup.topupId))).toBe('wallet_refund_free_credit');
    expect(await message(take('correction', 30_000))).toBe('accepted');
    // 500 were free, and 300 of the calls are paid from them now that all paid money went back.
    expect(await balance(o.accountId)).toBe(20_000);
    const [item] = await all('SELECT id FROM billing_reconciliation_items WHERE account_id=$1', [o.accountId]);
    expect((await all("SELECT crm_platform_reconciliation_resolve($1,$2,'Taken from the balance by hand') AS ok", [item.id, STAFF]))[0].ok).toBe(true);
    // Razorpay may tell it again: the item stays resolved and no other one opens.
    expect(await tell()).toBe(200);
    await work(o.accountId);
    expect(await all('SELECT kind, status FROM billing_reconciliation_items WHERE account_id=$1', [o.accountId])).toEqual([{ kind: 'topup_refund_unrecorded', status: 'resolved' }]);
  });

  it('a dispute goes to staff and takes nothing back', async () => {
    const o = await ordered(), payment = paid();
    await pay(o, payment);
    expect(await deliver('payment.dispute.created', o.orderId, payment, { dispute: { entity: { id: `disp_T${tag}1`, amount: CHARGE } } })).toBe(200);
    await work(o.accountId);
    expect(await items(o.accountId)).toEqual([`topup_dispute disp_T${tag}1`]);
    expect(await balance(o.accountId)).toBe(CREDIT);
  });

  describe('a deleted workspace', () => {
    const ON = { WORKSPACE_PURGE_ENABLED: 'true' };
    const due = (id: string) => all("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,purge_after) VALUES($1,'closing',now() - interval '31 days',now() - interval '1 day')", [id]);
    const left = async (id: string) => (await all("SELECT account_id, detail FROM billing_reconciliation_items WHERE kind='wallet_left' AND source_ref=$1", [id]))[0];

    it('leaves an item with the money that was left and the payments it came from', async () => {
      const o = await ordered(), payment = paid(), empty = await ordered();
      await pay(o, payment);
      await staffRefund(o.accountId, o.topupId, 10_000);
      await due(o.accountId);
      await due(empty.accountId);
      expect((await runWorkspacePurge(o.accountId, ON)).state).toBe('purged');
      expect((await runWorkspacePurge(empty.accountId, ON)).state).toBe('purged');
      expect(await left(o.accountId)).toEqual({ account_id: null, detail: { workspace_id: o.accountId, balance_paise: CREDIT - 10_000,
        payments: [{ payment_id: payment.id, left_paise: CREDIT - 10_000, refundable_paise: CREDIT - 10_000, refundable_with_gst_paise: CHARGE - 11_800 }], uncredited_payment_ids: [] } });
      expect(await left(empty.accountId)).toBeUndefined();
      expect(await all('SELECT 1 FROM voice_wallet_ledger WHERE account_id=$1', [o.accountId])).toEqual([]);
    });

    it('says what of it may be paid back: no free credit, and one limit for all payments together', async () => {
      const o = await ordered(), first = paid(), second = paid();
      await pay(o, first);
      const again = await startTopup(o, 500);
      await pay({ ...o, ...again }, second);
      await all("SELECT crm_platform_voice_wallet_entry($1,'credit',30000,NULL,$2,$3,'Written by a database test')", [o.accountId, randomUUID(), STAFF]);
      await spend(o.accountId, 40_050);
      await due(o.accountId);
      expect((await runWorkspacePurge(o.accountId, ON)).state).toBe('purged');
      // 59,950 of the paid money are left: whole rupees of it, the newest payment first.
      expect((await left(o.accountId)).detail).toMatchObject({ balance_paise: 89_950, payments: [
        { payment_id: second.id, left_paise: 50_000, refundable_paise: 50_000, refundable_with_gst_paise: 59_000 },
        { payment_id: first.id, left_paise: 50_000, refundable_paise: 9_900, refundable_with_gst_paise: 11_682 }] });
    });

    it('never loses a payment that arrives during the purge', async () => {
      for (let round = 0; round < 3; round++) {
        const o = await ordered(), payment = paid();
        expect(await deliver('payment.captured', o.orderId, payment)).toBe(200);
        await due(o.accountId);
        const [purge] = await Promise.all([runWorkspacePurge(o.accountId, ON), work(o.accountId)]);
        expect(purge.state).toBe('purged');
        const item = await left(o.accountId);
        expect(item.detail.balance_paise === CREDIT || item.detail.uncredited_payment_ids.includes(payment.id)).toBe(true);
      }
    });
  });

  it('writes no provider id and no customer detail to a log', () => {
    expect(printed.filter((line) => /(order|pay|rfnd|disp)_|example\.invalid|Topup Clinic/.test(line))).toEqual([]);
  });
});
