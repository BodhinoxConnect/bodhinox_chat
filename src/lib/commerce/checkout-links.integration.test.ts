// Backlog 313 c on PostgreSQL with the constrained roles: the source of a checkout link, its first load through the public route,
// the report, a second workspace, and erasing the customer.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as view } from '@/app/api/public/shop/[token]/route';
import { runAnalytics } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { prepareWhatsAppOrderJob } from './checkout';
import { checkoutLinkReport, markLinkOpened, type CheckoutLinkSource } from './checkout-links';
import { issueSessionTx, sendStaffStorefrontLink, type StorefrontPurpose } from './storefront';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), owner = randomUUID();
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari';
let db: pg.Client;
const q = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const contact = async (account: string) => (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Buyer',$3) RETURNING id",
  [account, owner, `1415${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`]))[0].id;
const order = async (account: string, buyer: string, paid = false) => (await q<{ id: string }>(`INSERT INTO orders(account_id,contact_id,source,status,currency,subtotal_minor,paid_at)
  VALUES($1,$2,'whatsapp',$3,'INR',10000,$4) RETURNING id`, [account, buyer, paid ? 'paid' : 'new', paid ? new Date() : null]))[0].id;

async function link(source: CheckoutLinkSource, over: { account?: string; contactId?: string; purpose?: StorefrontPurpose; orderId?: string } = {}) {
  const account = over.account ?? A, contactId = over.contactId ?? await contact(account);
  const made = await withTenant({ accountId: account, role: 'owner' }, (tx) => issueSessionTx(tx, account, { sessionId: randomUUID(), contactId,
    conversationId: null, whatsappConfigId: null, purpose: over.purpose ?? 'shop', source, orderId: over.orderId ?? null, ttlHours: 24, createdBy: null }), getWorkerPrisma());
  return { id: made.sessionId, token: made.token, contactId };
}
const load = (token: string, headers: Record<string, string> = {}, method = 'GET') => view(new Request('https://app.example.test/api/public/shop/x', {
  method, headers: { 'user-agent': PHONE, 'x-forwarded-for': '203.0.113.31', ...headers } }), { params: Promise.resolve({ token }) });
const row = async (id: string) => (await q<{ source: string | null; opened_at: Date | null; version: number }>(
  'SELECT source, opened_at, version FROM storefront_sessions WHERE id=$1', [id]))[0];
const opened = (id: string) => vi.waitFor(async () => { const at = (await row(id)).opened_at; expect(at).not.toBeNull(); return at!; }, { timeout: 5_000 });
/** Long enough for a write that should not happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const report = (account: string) => runAnalytics({ accountId: account, userId: owner, role: 'owner' }, (tx, timezone) => checkoutLinkReport(tx, account, parseRange({ preset: '7d' }, timezone)));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('checkout links (backlog 313 c) on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Links','test-only-hash')", [owner, `${owner}@example.invalid`]);
    for (const account of [A, B]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Links',$2)", [account, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'pro')", [account]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, owner]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [account]);
      await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',4000)", [account]);
      await q("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'razorpay','test','rzp_test_LINKS','enc')", [account]);
    }
  });
  beforeEach(async () => {
    vi.stubEnv('CLICK_DETAILS_ENABLED', 'true');
    await q('DELETE FROM storefront_sessions WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (!db) return;
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM auth_users WHERE id=$1', [owner]);
    await db.end();
    await disconnectDatabases();
  });

  it('writes the first load of the page once, and leaves the version alone', async () => {
    const made = await link('flow');
    expect(await row(made.id)).toEqual({ source: 'flow', opened_at: null, version: 1 });
    const response = await load(made.token);
    expect(response.status).toBe(200);
    // The buyer's page is told nothing about it.
    expect(await response.text()).not.toMatch(/opened_?at|"source"/i);
    const first = await opened(made.id);
    // A later load starts no second transaction: only the page's own.
    const transactions = vi.spyOn(getWorkerPrisma(), '$transaction');
    expect((await load(made.token)).status).toBe(200);
    await settle();
    expect(transactions).toHaveBeenCalledTimes(1);
    expect(await row(made.id)).toEqual({ source: 'flow', opened_at: first, version: 1 });
  });

  it.each<[string, Record<string, string>, string?]>([['a HEAD check', {}, 'HEAD'], ['a robot', { 'user-agent': 'Googlebot/2.1' }], ['a link preview', { 'user-agent': 'WhatsApp/2.24.1 A' }],
    ['a request without a browser text', { 'user-agent': '' }], ['a prefetch', { 'sec-purpose': 'prefetch;prerender' }]])('answers %s without counting it', async (_name, headers, method) => {
    const made = await link('ai');
    expect((await load(made.token, headers, method)).status).toBe(200);
    await settle();
    expect((await row(made.id)).opened_at).toBeNull();
  });

  it.each(['', 'TRUE', '1'])('stores neither while the switch is %j', async (off) => {
    vi.stubEnv('CLICK_DETAILS_ENABLED', off);
    const made = await link('team');
    expect((await load(made.token)).status).toBe(200);
    await settle();
    expect(await row(made.id)).toEqual({ source: null, opened_at: null, version: 1 });
  });

  it('opens the page although the load cannot be stored', async () => {
    const made = await link('shop');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await q('BEGIN');
    try {
      await q('SELECT 1 FROM storefront_sessions WHERE id=$1 FOR UPDATE', [made.id]);
      expect((await load(made.token)).status).toBe(200);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('[storefront] first open not stored', expect.objectContaining({ code: '55P03' })), { timeout: 5_000 });
      expect(JSON.stringify(log.mock.calls)).not.toContain(made.token);
    } finally {
      await q('ROLLBACK');
    }
    expect((await row(made.id)).opened_at).toBeNull();
    await load(made.token);
    await opened(made.id);
  });

  it('keeps nothing about a link that only shows an order status', async () => {
    const buyer = await contact(A);
    const made = await link('team', { contactId: buyer, purpose: 'status', orderId: await order(A, buyer) });
    expect((await load(made.token)).status).toBe(200);
    await settle();
    expect((await row(made.id)).opened_at).toBeNull();
    expect(await report(A)).toEqual([]);
  });

  it('never writes to a link of another workspace, nor as the app role', async () => {
    const theirs = await link('flow', { account: B });
    await markLinkOpened(A, theirs.id);
    expect((await row(theirs.id)).opened_at).toBeNull();
    const asApp = withTenant({ accountId: B, userId: owner, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE storefront_sessions SET opened_at=now() WHERE id=${theirs.id}::uuid`, getPrisma());
    await expect(asApp).rejects.toThrow(/permission denied/);
    // The same call for its own workspace does write.
    await markLinkOpened(B, theirs.id);
    expect((await row(theirs.id)).opened_at).not.toBeNull();
    expect(await report(A)).toEqual([]);
    expect(await report(B)).toEqual([{ source: 'flow', made: 1, opened: 1, ordered: 0, paid: 0 }]);
  });

  it('counts made, opened, ordered and paid per source, and never calls an old link a zero of one', async () => {
    const paid = await link('flow'), ordered = await link('flow');
    await link('flow');
    await markLinkOpened(A, paid.id);
    await markLinkOpened(A, ordered.id);
    await q('UPDATE storefront_sessions SET order_id=$2 WHERE id=$1', [paid.id, await order(A, paid.contactId, true)]);
    await q('UPDATE storefront_sessions SET order_id=$2 WHERE id=$1', [ordered.id, await order(A, ordered.contactId)]);
    const buyer = await contact(A);
    await link('order', { contactId: buyer, purpose: 'order', orderId: await order(A, buyer, true) });
    vi.stubEnv('CLICK_DETAILS_ENABLED', '');
    const old = await link('quote');
    // From before the switch, opened after it: no report could show it, so nothing is kept.
    await markLinkOpened(A, old.id);
    expect(await row(old.id)).toEqual({ source: null, opened_at: null, version: 1 });
    // An old pay link: its order was there first, so it is not one that was ordered from.
    const earlier = await contact(A);
    await link('order', { contactId: earlier, purpose: 'order', orderId: await order(A, earlier, true) });
    const early = await link('shop');
    await q("UPDATE storefront_sessions SET created_at=now() - interval '30 days' WHERE id=$1", [early.id]);
    expect(await report(A)).toEqual([
      { source: 'flow', made: 3, opened: 2, ordered: 2, paid: 1 },
      { source: 'order', made: 1, opened: 0, ordered: null, paid: 1 },
      { source: null, made: 2, opened: null, ordered: 0, paid: 1 },
    ]);
  });

  it('names the links of the team and of an order made in the chat', async () => {
    const buyer = await contact(A);
    const [{ id: conversationId }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [A, owner, buyer]);
    // No number is connected: the link is made, the send is refused.
    await expect(sendStaffStorefrontLink({ accountId: A, userId: owner, role: 'owner' },
      { conversationId, purpose: 'shop', ttlHours: 24, message: null, clientRequestId: randomUUID() })).rejects.toThrow();
    const orderId = await order(A, buyer);
    await prepareWhatsAppOrderJob(A, { orderId });
    expect(await q('SELECT purpose, source FROM storefront_sessions WHERE account_id=$1 ORDER BY purpose', [A])).toEqual([{ purpose: 'order', source: 'order' }, { purpose: 'shop', source: 'team' }]);
  });

  it('goes with the customer when they are erased', async () => {
    const gone = await link('flow'), stays = await link('flow');
    await markLinkOpened(A, gone.id);
    expect(await runContactErasure(A, { contactId: gone.contactId })).toMatchObject({ contacts: 1 });
    expect(await row(gone.id)).toBeUndefined();
    expect((await row(stays.id)).source).toBe('flow');
  });
});
