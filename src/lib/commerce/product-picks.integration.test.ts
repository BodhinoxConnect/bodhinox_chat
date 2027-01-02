import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Backlog 357 on PostgreSQL: the nightly count, the picks for one customer, who may see them, and the automatic message (who the
// scan finds, every check at send time, unclear sends, the settings). Meta is never called: the engine senders are fakes.
const sends = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), auditUser: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: sends.text, engineSendTemplate: sends.template, engineSendInteractive: vi.fn(),
}));
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()), resolveAuditUserId: sends.auditUser,
}));

import { contactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { interpolateVars, loadPlaceholderContact, textValues } from '@/lib/flows/engine/control';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getPickSettings, handlePickJob, pickIntentKey, resetPickScheduleForTests, runPickScan, savePickSettings, schedulePickScans } from './product-pick-message';
import { contactPick, loadPicksTx, resetProductPairsScheduleForTests, runProductPairs, scheduleProductPairs } from './product-picks';
import { PICK_LIMITS, type PickMessageInput } from './product-picks-config';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const DAY = 86_400_000;
/** Noon today in the workspace's zone (UTC): inside the hours of the message. */
const NOON = new Date(new Date().setUTCHours(12, 0, 0, 0));
const at = (hour: number) => new Date(new Date(NOON).setUTCHours(hour, 0, 0, 0));
const TODAY = NOON.toISOString().slice(0, 10).replaceAll('-', '');
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), agent = randomUUID(), viewer = randomUUID(), number = randomUUID();
const handle = `pp-${account.slice(0, 8)}`;
type Actor = TenantContext & { userId: string };
const asAdmin: Actor = { accountId: account, userId: owner, role: 'owner' };
const asAgent: Actor = { accountId: account, userId: agent, role: 'agent' };
const asViewer: Actor = { accountId: account, userId: viewer, role: 'viewer' };
const asOther: Actor = { accountId: other, userId: owner, role: 'owner' };
const INPUT: PickMessageInput = { enabled: true, gap_days: 30, template: { name: 'pp_ok', language: 'en' } };
let db: pg.Client;
let phone = 0;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const app = <T,>(ctx: TenantContext, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(ctx, fn, getPrisma());

interface Product { id: string; variant: string; name: string }
async function product(name: string, { accountId = account, status = 'published', soldOut = false, digital = false } = {}): Promise<Product> {
  const id = randomUUID(), variant = randomUUID();
  await q('INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at,is_digital) VALUES($1,$2,$3,$4,now(),$5)', [id, accountId, name, status, digital]);
  await q('INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,$3,$4,25000,$5)',
    [variant, accountId, id, `PP-${id.slice(0, 8)}`, soldOut]);
  return { id, variant, name };
}
async function person({ optedIn = true, chat = true, accountId = account } = {}): Promise<string> {
  const id = randomUUID();
  await q("INSERT INTO contacts(id,account_id,user_id,name,phone,opted_in_at) VALUES($1,$2,$3,'Asha',$4,CASE WHEN $5 THEN now() END)",
    [id, accountId, owner, `+14168${String(++phone).padStart(6, '0')}`, optedIn]);
  if (chat && accountId === account)
    await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)', [account, owner, id, number]);
  return id;
}
interface Over { days?: number; status?: string; paid?: boolean; accountId?: string; gifts?: Product[] }
async function order(contactId: string | null, products: Product[], { days = 30, status = 'fulfilled', paid = true, accountId = account, gifts = [] }: Over = {}) {
  const id = randomUUID(), when = new Date(NOON.getTime() - days * DAY - 60_000);
  await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,paid_at,amount_paid_minor,created_at)
    VALUES($1,$2,'storefront',$3,'INR',1000,0,0,true,1000,$4,$5,$6,$7,$5)`, [id, accountId, contactId, status, when, paid ? when : null, paid ? 1000 : 0]);
  for (const [p, gift] of [...products.map((x) => [x, false] as const), ...gifts.map((x) => [x, true] as const)])
    await q("INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency,variant_id,is_gift) VALUES($1,$2,'x',1,$3,'INR',$4,$5)",
      [accountId, id, gift ? 0 : 1000, p.variant, gift]);
  return id;
}
/** An order whose lines have no variant, as the stores' and an unpriced WhatsApp cart's. */
async function bare(contactId: string | null, lines: { sku?: string; retailer?: string; name: string | null }[]): Promise<string> {
  const id = await order(contactId, []);
  for (const l of lines) await q("INSERT INTO order_items(account_id,order_id,name,sku,retailer_id,quantity,unit_price_minor,currency) VALUES($1,$2,$3,$4,$5,1,1000,'INR')",
    [account, id, l.name, l.sku ?? null, l.retailer ?? null]);
  return id;
}
const skuOf = (p: Product) => `PP-${p.id.slice(0, 8)}`;
const times = async (n: number, run: () => Promise<unknown>) => { for (let i = 0; i < n; i++) await run(); };
const pairs = async (accountId = account) => Object.fromEntries((await q<{ k: string; orders: number }>(
  `SELECT a.name || '>' || b.name AS k, r.orders FROM shop_product_pairs r JOIN shop_products a ON a.id=r.product_id JOIN shop_products b ON b.id=r.suggested_id
   WHERE r.account_id=$1`, [accountId])).map((r) => [r.k, r.orders]));
const view = (contactId: string, p: Product) => q('INSERT INTO shop_product_views(account_id,contact_id,product_id,viewed_at) VALUES($1,$2,$3,now())', [account, contactId, p.id]);
const picks = async (contactId: string, views = true) =>
  (await withTenant({ accountId: account, role: 'owner' }, (tx) => loadPicksTx(tx, account, contactId, { limit: 9, views }), getWorkerPrisma())).map((p) => p.name);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('recommended products on PostgreSQL (backlog 357)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Picks', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, agent, viewer]]);
    for (const [id, shop] of [[account, handle], [other, `pp-${other.slice(0, 8)}`]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Picks',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [id]);
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [id, shop]);
      await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'UTC')", [id]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($1,$3,'viewer')", [account, agent, viewer]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'test-token','connected',true)",
      [number, account, owner, `pn-${account}`]);
    for (const [name, category, body] of [['pp_ok', 'Marketing', 'Hi {{1}}, try {{2}}: {{3}}'], ['pp_no_product', 'Marketing', 'Hi {{1}}'],
      ['pp_four', 'Marketing', '{{1}} {{2}} {{3}} {{4}}'], ['pp_utility', 'Utility', 'Hi {{1}} {{2}}']])
      await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,$3,'en',$4,'APPROVED',$5)", [account, owner, name, category, body]);
  });

  beforeEach(async () => {
    vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    sends.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    sends.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    sends.auditUser.mockReset().mockResolvedValue(owner);
    for (const table of ['shop_product_pairs', 'shop_product_views', 'orders', 'send_guard_settings', 'shop_products'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[account, other]]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
    await savePickSettings(asAdmin, INPUT);
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, agent, viewer]]);
      await db.end();
    }
    await disconnectDatabases();
  }, 120_000);

  describe('the nightly count', () => {
    it('counts paid orders of 180 days, pairs from 3 on, both ways, and no gifts, cancelled, unpaid or old orders', async () => {
      const [a, b, c, d] = [await product('A'), await product('B'), await product('C'), await product('D')];
      await times(3, () => order(null, [a, b]));
      await times(2, () => order(null, [a, c]));
      await order(null, [a, c], { status: 'cancelled' });
      await order(null, [a, c], { paid: false, status: 'new' });
      await order(null, [a, c], { days: 181 });
      await times(3, () => order(null, [a], { gifts: [d] }));
      await runProductPairs(account, NOON);
      expect(await pairs()).toEqual({ 'A>A': 8, 'B>B': 3, 'C>C': 2, 'A>B': 3, 'B>A': 3 });
    });

    it('replaces yesterday\'s count, also when two run at once', async () => {
      const [a, b] = [await product('A'), await product('B')];
      const gone = [await order(null, [a, b]), await order(null, [a, b]), await order(null, [a, b])];
      await runProductPairs(account, NOON);
      expect(await pairs()).toMatchObject({ 'A>B': 3 });
      await q('DELETE FROM orders WHERE id=$1', [gone[0]]);
      await Promise.all([runProductPairs(account, NOON), runProductPairs(account, NOON)]);
      expect(await pairs()).toEqual({ 'A>A': 2, 'B>B': 2 });
    });

    it('recognises lines without a variant by SKU, then by the exact name, never by a name two products have; a full refund does not count', async () => {
      const [a, b] = [await product('A'), await product('B')];
      await product('Twin');
      await product('Twin');
      await times(2, () => order(null, [a, b]));
      // Shopify or WooCommerce: a SKU and a name; the SKU wins. A WhatsApp cart: the catalogue id, which is the SKU.
      await bare(null, [{ sku: skuOf(a), name: 'B' }, { name: 'B' }]);
      await bare(null, [{ retailer: skuOf(a), name: null }, { name: 'B' }]);
      await bare(null, [{ sku: skuOf(a), name: 'x' }, { name: 'Twin' }, { name: 'b' }, { sku: 'unknown', name: 'nothing like it' }]);
      await runProductPairs(account, NOON);
      expect(await pairs()).toEqual({ 'A>A': 5, 'B>B': 4, 'A>B': 4, 'B>A': 4 });
      await q("UPDATE orders SET refund_state='full' WHERE id=$1", [await bare(null, [{ name: 'A' }, { name: 'B' }])]);
      await q("UPDATE orders SET refund_state='partial' WHERE id=$1", [await bare(null, [{ name: 'A' }, { name: 'B' }])]);
      await runProductPairs(account, NOON);
      expect(await pairs()).toMatchObject({ 'A>A': 6, 'A>B': 5 });
    });

    it('leaves an order with more than 50 products out of the pairs, not out of the best sellers', async () => {
      const many: Product[] = [];
      for (let i = 0; i <= PICK_LIMITS.maxOrderProducts; i++) many.push(await product(`M${i}`));
      await times(3, () => order(null, many));
      expect(await runProductPairs(account, NOON)).toBe(many.length);
    });

    it('is queued once per workspace and night, and not at all with the switch off', async () => {
      await order(await person(), [await product('A')]);
      const mine = async () => (await q("SELECT 1 FROM jobs WHERE tenant_id=$1 AND type='commerce.product_pairs'", [account])).length;
      resetProductPairsScheduleForTests();
      await scheduleProductPairs(at(1).getTime(), true);
      expect(await mine()).toBe(0);
      await scheduleProductPairs(NOON.getTime(), true);
      await scheduleProductPairs(NOON.getTime(), true);
      expect(await mine()).toBe(1);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await scheduleProductPairs(NOON.getTime(), true)).toBe(0);
      expect(await runProductPairs(account, NOON)).toBe(0);
      expect(await pairs()).toEqual({});
    });
  });

  describe('the picks', () => {
    it('come bought together first, then looked at, then best sellers, and never bought, hidden, sold out, deleted or a download', async () => {
      const [mine, with1, with2, looked, best, soldOut, hidden, download, archived] = [await product('Mine'), await product('With 1'), await product('With 2'), await product('Looked'),
        await product('Best'), await product('Sold out', { soldOut: true }), await product('Hidden', { status: 'draft' }), await product('Download', { digital: true }), await product('Archived')];
      await times(4, () => order(null, [mine, with1, soldOut, hidden, download, archived]));
      await times(3, () => order(null, [mine, with2]));
      await times(9, () => order(null, [best]));
      await runProductPairs(account, NOON);
      await q('UPDATE shop_variants SET archived_at=now() WHERE id=$1', [archived.variant]);
      const buyer = await person(), stranger = await person();
      await order(buyer, [mine]);
      await view(buyer, looked);
      await view(buyer, mine);
      expect(await picks(buyer)).toEqual(['With 1', 'With 2', 'Looked', 'Best']);
      // What they looked at is for the message only, never for staff.
      expect(await picks(buyer, false)).toEqual(['With 1', 'With 2', 'Best']);
      expect(await picks(stranger)).toEqual(['Best', 'Mine', 'With 1', 'With 2']);
      // In an order already, also an unpaid one. A cancelled one does not count as bought.
      await order(buyer, [with1], { paid: false, status: 'new' });
      await order(buyer, [with2], { paid: false, status: 'cancelled' });
      expect(await picks(buyer)).toEqual(['With 2', 'Looked', 'Best']);
      await q('DELETE FROM shop_products WHERE id=$1', [with2.id]);
      expect(await picks(buyer)).toEqual(['Looked', 'Best']);
    });

    it('never offer what was bought in Shopify, WooCommerce or an unpriced WhatsApp cart, to staff neither', async () => {
      const [bySku, byCart, byName, twin1, twin2, goes, left] = [await product('By SKU'), await product('By cart'), await product('By name'), await product('Twin'),
        await product('Twin'), await product('Goes with it'), await product('Left')];
      await times(3, () => order(null, [bySku, goes]));
      for (const p of [byCart, byName, twin1, twin2, left]) await order(null, [p]);
      await runProductPairs(account, NOON);
      const buyer = await person();
      await bare(buyer, [{ sku: skuOf(bySku), name: 'Another name' }, { retailer: skuOf(byCart), name: null }, { name: 'By name' }, { name: 'Twin' }]);
      expect(await picks(buyer)).toEqual(['Goes with it', 'Left']);
      expect((await contactCommerceSummary(asAgent, buyer))!.picks!.map((p) => p.name)).toEqual(['Goes with it', 'Left']);
    });

    it('reach past more than 50 sold-out best sellers', async () => {
      const gone: Product[] = [];
      for (let i = 0; i < 51; i++) gone.push(await product(`Gone ${i}`, { soldOut: true }));
      await times(2, () => order(null, gone));
      await order(null, [await product('In stock')]);
      await runProductPairs(account, NOON);
      expect(await contactPick(account, await person())).toMatchObject({ name: 'In stock' });
    });

    it('give the link in the published shop, and nothing when nothing fits or the shop is closed', async () => {
      const p = await product('Only');
      const buyer = await person();
      expect(await contactPick(account, buyer)).toBeNull();
      await order(null, [p]);
      await runProductPairs(account, NOON);
      expect(await contactPick(account, buyer)).toMatchObject({ id: p.id, name: 'Only', url: expect.stringMatching(new RegExp(`^https?://.+/p/${p.id}$`)) });
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      expect(await contactPick(account, buyer)).toBeNull();
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    });

    it('show three in the contact\'s panel to agents, none to viewers, no field with the switch off, and stay in the workspace', async () => {
      const list = [await product('A'), await product('B'), await product('C'), await product('D')];
      for (const p of list) await order(null, [p]);
      await runProductPairs(account, NOON);
      const buyer = await person();
      expect((await contactCommerceSummary(asAgent, buyer))!.picks).toHaveLength(PICK_LIMITS.panel);
      expect((await contactCommerceSummary(asViewer, buyer))!.picks).toBeNull();
      const theirs = await person({ accountId: other });
      expect((await contactCommerceSummary(asOther, theirs))!.picks).toEqual([]);
      expect(await contactPick(other, buyer)).toBeNull();
      const readable = (ctx: TenantContext) => app(ctx, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_product_pairs`).then((r) => r.length);
      expect([await readable(asAgent), await readable(asViewer), await readable(asOther)]).toEqual([4, 0, 0]);
      for (const run of [(tx: TenantTransaction) => tx.$executeRaw`DELETE FROM shop_product_pairs`,
        (tx: TenantTransaction) => tx.$executeRaw`INSERT INTO shop_product_pairs(account_id,product_id,suggested_id,orders) VALUES(${account}::uuid,${list[0].id}::uuid,${list[1].id}::uuid,9)`])
        await expect(app(asAdmin, run)).rejects.toThrow(/permission denied|row-level security/);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await contactCommerceSummary(asAgent, buyer)).not.toHaveProperty('picks');
    });

    it('fill {{contact.productpick}} and its link in a flow, and stay empty with the switch off or nothing that fits', async () => {
      const buyer = await person();
      const run = { account_id: account, contact_id: buyer, conversation_id: null };
      const TEXT = 'Try {{contact.productpick}}: {{contact.productlink|our shop}}';
      const filled = async () => interpolateVars(TEXT, {}, await textValues(run, TEXT));
      expect(await filled()).toBe('Try : our shop');
      const p = await product('Blue mug');
      await order(null, [p]);
      await runProductPairs(account, NOON);
      expect(await filled()).toMatch(new RegExp(`^Try Blue mug: https?://.+/p/${p.id}$`));
      // A text without them never looks.
      expect((await loadPlaceholderContact(account, buyer, null, [])).fields).not.toHaveProperty('productpick', 'Blue mug');
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await filled()).toBe('Try : our shop');
    });
  });

  describe('the message', () => {
    const queued = async () => (await q<{ id: string }>("SELECT payload->>'contactId' AS id FROM jobs WHERE tenant_id=$1 AND type='commerce.product_pick' ORDER BY created_at", [account])).map((r) => r.id);
    const payload = (contactId: string, day = TODAY) => ({ contactId, key: `${contactId}:${day}` });
    const run = (contactId: string, now = NOON, day = TODAY) => handlePickJob(account, payload(contactId, day), randomUUID(), now);
    const rowOf = async (contactId: string, day = TODAY) => (await q<{ status: string; reason: string | null }>(
      "SELECT status, reason FROM contact_nudges WHERE kind='product_pick' AND subject_key=$1", [`${contactId}:${day}`]))[0];
    const nudge = (contactId: string, kind: string, status: string, days: number) => q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at,updated_at,settled_at)
      VALUES($1,$2,$3,$4,$5,$6,$6,$6)`, [account, contactId, kind, randomUUID(), status, new Date(NOON.getTime() - days * DAY)]);
    const intentOf = async (contactId: string) => (await q<{ id: string }>('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${pickIntentKey(`${contactId}:${TODAY}`)}`]))[0]?.id;
    let old: Product, best: Product;
    const buyer = async (options: Parameters<typeof person>[0] = {}, over: Over = {}) => {
      const id = await person(options);
      await order(id, [old], over);
      return id;
    };
    beforeEach(async () => {
      old = await product('Old');
      best = await product('Best');
      await times(2, () => order(null, [best]));
      await runProductPairs(account, NOON);
    });

    it('goes once, with the name, the product and the link', async () => {
      const id = await buyer();
      expect(await runPickScan(account, TODAY, NOON)).toBe(1);
      expect(await queued()).toEqual([id]);
      expect([await run(id), await run(id)]).toEqual(['sent', null]);
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(sends.text).not.toHaveBeenCalled();
      const sentWith = JSON.stringify(sends.template.mock.calls[0]);
      for (const text of ['Asha', 'Best', `/p/${best.id}`]) expect(sentWith).toContain(text);
      expect(await rowOf(id)).toMatchObject({ status: 'sent', reason: null });
      expect(await runPickScan(account, TODAY, NOON)).toBe(0);
    });

    it('two jobs for one person at the same moment send one message', async () => {
      const id = await buyer();
      await Promise.all([run(id), run(id, NOON, '20260102')]);
      expect(sends.template).toHaveBeenCalledTimes(1);
    });

    it('the scan leaves out people without an opt-in, opted out, blocked, archived, with a new order, or with a message in the gap', async () => {
      const good = await buyer(), later = await buyer();
      await buyer({ optedIn: false });
      const [out, blocked, archived, recent, had, tried] = [await buyer(), await buyer(), await buyer(), await buyer(), await buyer(), await buyer()];
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out]);
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked]);
      await q('UPDATE contacts SET archived_at=now() WHERE id=$1', [archived]);
      await order(recent, [old], { days: 3, paid: false, status: 'new' });
      await nudge(had, 'product_pick', 'sent', 29);
      await nudge(later, 'product_pick', 'sent', 31);
      await nudge(tried, 'product_pick', 'skipped', 2);
      await buyer({}, { days: 200 });
      expect(await runPickScan(account, TODAY, NOON)).toBe(2);
      expect((await queued()).sort()).toEqual([good, later].sort());
    });

    it('queues nothing while it cannot send or is off', async () => {
      await buyer();
      const refused = async (set: string, back: string) => {
        await q(set, [account]);
        expect(await runPickScan(account, TODAY, NOON)).toBe(0);
        await q(back, [account]);
      };
      await refused("UPDATE message_templates SET status='PAUSED' WHERE account_id=$1 AND name='pp_ok'", "UPDATE message_templates SET status='APPROVED' WHERE account_id=$1 AND name='pp_ok'");
      await refused('UPDATE shop_storefronts SET published=false WHERE account_id=$1', 'UPDATE shop_storefronts SET published=true WHERE account_id=$1');
      await refused('UPDATE shop_marketing_settings SET product_pick_enabled=false WHERE account_id=$1', 'UPDATE shop_marketing_settings SET product_pick_enabled=true WHERE account_id=$1');
      await refused("UPDATE account_subscriptions SET status='suspended', suspended_at=now() WHERE account_id=$1", "UPDATE account_subscriptions SET status='active', suspended_at=NULL WHERE account_id=$1");
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await runPickScan(account, TODAY, NOON)).toBe(0);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
      expect(await runPickScan(account, TODAY, NOON)).toBe(1);
    });

    it('scans once a day, between 10:00 and 20:00, and only for workspaces that turned it on', async () => {
      const mine = async () => (await q("SELECT 1 FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='commerce.product_pick_scan'", [[account, other]])).length;
      resetPickScheduleForTests();
      await schedulePickScans(at(9).getTime(), true);
      await schedulePickScans(at(20).getTime(), true);
      expect(await mine()).toBe(0);
      await schedulePickScans(at(10).getTime(), true);
      await schedulePickScans(at(19).getTime(), true);
      expect(await mine()).toBe(1);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await schedulePickScans(NOON.getTime(), true)).toBe(0);
    });

    it('checks everything again when it runs, and sends nothing when nothing fits', async () => {
      const stop = await buyer(), ordered = await buyer(), nudged = await buyer(), paused = await buyer(), silent = await buyer({ chat: false }), none = await buyer();
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [stop]);
      await order(ordered, [old], { days: 1, paid: false, status: 'new' });
      await nudge(nudged, 'browse_reminder', 'sent', 0.5);
      await q('UPDATE conversations SET bot_paused=true WHERE contact_id=$1', [paused]);
      const results = [];
      for (const id of [stop, ordered, nudged, paused, silent]) results.push(await run(id));
      expect(results).toEqual([expect.stringMatching(/opt/), 'order_placed', 'cooldown', 'bot_paused', 'no_conversation']);
      await q("UPDATE shop_products SET status='draft' WHERE id=$1", [best.id]);
      expect(await run(none)).toBe('no_pick');
      expect(await rowOf(none)).toMatchObject({ status: 'skipped', reason: 'no_pick' });
      await q("UPDATE shop_products SET status='published' WHERE id=$1", [best.id]);
      const off = await buyer();
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect([await run(off), await rowOf(off)]).toEqual([null, undefined]);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
      await savePickSettings(asAdmin, { ...INPUT, enabled: false });
      expect([await run(off), await rowOf(off)]).toEqual([null, undefined]);
      expect(sends.template).not.toHaveBeenCalled();
    });

    it('waits for quiet hours to end, and without them never goes at night', async () => {
      const night = await buyer(), held = await buyer();
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end) VALUES($1,false,0,1439)', [account]);
      expect(await run(night, at(23))).toBe('quiet_hours');
      await q('UPDATE send_guard_settings SET quiet_hours_enabled=true WHERE account_id=$1', [account]);
      expect(await run(held)).toBe('held_quiet_hours');
      expect(await rowOf(held)).toBeUndefined();
      const waiting = await q<{ run_at: Date }>("SELECT run_at FROM jobs WHERE tenant_id=$1 AND type='commerce.product_pick'", [account]);
      expect(waiting).toHaveLength(1);
      expect(waiting[0].run_at.getTime()).toBeGreaterThan(NOON.getTime());
      expect(sends.template).not.toHaveBeenCalled();
    });

    it('a claimed message that is tried again keeps the hours of a new one, and only "Send again" may go at night', async () => {
      const [late, day, reviewed] = [await buyer(), await buyer(), await buyer()];
      await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled) VALUES($1,false)', [account]);
      const claimed = (id: string) => q("INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,updated_at,created_at) VALUES($1,$2,'product_pick',$3,now()-interval '2 days',now()-interval '2 days')", [account, id, `${id}:${TODAY}`]);
      for (const id of [late, day]) await claimed(id);
      expect(await run(late, at(23))).toBe('quiet_hours');
      expect(await rowOf(late)).toEqual({ status: 'skipped', reason: 'quiet_hours' });
      // While it is sent the row counts as of now, so another reminder sees it.
      let fresh: unknown;
      sends.template.mockImplementationOnce(async () => {
        fresh = (await q("SELECT updated_at > now() - interval '1 hour' AS fresh FROM contact_nudges WHERE contact_id=$1", [day]))[0];
        return { whatsapp_message_id: 'wamid.day' };
      });
      expect([await run(day), fresh]).toEqual(['sent', { fresh: true }]);
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      await run(reviewed);
      await resolveNeedsReview(asAdmin, await intentOf(reviewed), 'send_again');
      expect(await run(reviewed, at(23))).toBe('sent');
    });

    it('counts in the weekly marketing limit', async () => {
      await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit,quiet_hours_enabled) VALUES($1,1,false)', [account]);
      await savePickSettings(asAdmin, { ...INPUT, gap_days: 7 });
      const id = await buyer();
      expect(await run(id)).toBe('sent');
      await q("UPDATE contact_nudges SET created_at=now()-interval '9 days', updated_at=now()-interval '9 days', settled_at=now()-interval '9 days' WHERE contact_id=$1", [id]);
      const again = await run(id, NOON, '20260101');
      expect(again).toMatch(/limit/);
      expect(await rowOf(id, '20260101')).toMatchObject({ status: 'skipped', reason: again });
      expect(sends.template).toHaveBeenCalledTimes(1);
    });

    it('never repeats an unclear send by itself, and "Send again" or "It was sent" settles it', async () => {
      const id = await buyer(), arrived = await buyer(), refused = await buyer();
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      expect([await run(id), await run(id)]).toEqual(['uncertain', null]);
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowOf(id)).toMatchObject({ status: 'outcome_unknown' });
      const review = await intentOf(id);
      expect((await listNeedsReview(asAdmin)).items.find((item) => item.id === review)).toMatchObject({ contact: { id } });
      await resolveNeedsReview(asAdmin, review, 'send_again');
      expect(await run(id)).toBe('sent');
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await run(arrived)).toBe('uncertain');
      await resolveNeedsReview(asAdmin, await intentOf(arrived), 'was_sent');
      expect(await handlePickJob(account, { ...payload(arrived), confirmed: true }, randomUUID(), NOON)).toBe('sent');
      expect(await rowOf(arrived)).toMatchObject({ status: 'sent' });
      sends.template.mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131000 }));
      expect([await run(refused), await rowOf(refused)]).toEqual(['provider_rejected', { status: 'failed', reason: 'provider_rejected' }]);
      expect(sends.template).toHaveBeenCalledTimes(4);
    });

    it('a deleted contact leaves no message record and no pick, and its waiting job does nothing', async () => {
      const id = await buyer();
      expect(await run(id)).toBe('sent');
      await view(id, best);
      await q('DELETE FROM contacts WHERE id=$1', [id]);
      expect(await q('SELECT 1 FROM contact_nudges WHERE contact_id=$1 UNION ALL SELECT 1 FROM shop_product_views WHERE contact_id=$1', [id])).toEqual([]);
      expect(await run(id, NOON, '20260101')).toBeNull();
    });

    it('agents read the settings, only admins save them, and a message that could go out wrong is refused', async () => {
      expect(await getPickSettings(asAgent)).toMatchObject({ available: true, ...INPUT, template_usable: true, shop_open: true });
      await expect(savePickSettings(asAgent, INPUT)).rejects.toThrow();
      for (const [name, reason] of [['pp_utility', 'template'], ['nope', 'template'], ['pp_no_product', 'template_variables'], ['pp_four', 'template_variables']])
        await expect(savePickSettings(asAdmin, { ...INPUT, template: { name, language: 'en' } })).rejects.toMatchObject({ detail: { reason } });
      await expect(savePickSettings(asOther, INPUT)).rejects.toMatchObject({ detail: { reason: 'template' } });
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      await expect(savePickSettings(asAdmin, INPUT)).rejects.toMatchObject({ detail: { reason: 'needs_shop' } });
      await savePickSettings(asAdmin, { ...INPUT, enabled: false });
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      expect(await getPickSettings(asAgent)).toEqual({ available: false });
    });

    it('a big workspace: 20,000 orders are counted and the scan takes 500 a day, then the next ones', async () => {
      const list: Product[] = [];
      for (let i = 0; i < 40; i++) list.push(await product(`Bulk ${i}`));
      // No ANALYZE on purpose: right after an import the database has no statistics, and both queries must stay fast then.
      await q("INSERT INTO contacts(account_id,user_id,name,phone,opted_in_at) SELECT $1,$2,'Bulk','+1417' || lpad(n::text,7,'0'),now() FROM generate_series(1,2000) n", [account, owner]);
      await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,tax_inclusive,status,priced_at,paid_at,amount_paid_minor,created_at)
        SELECT $1,'storefront',id,'INR',1000,1000,true,'fulfilled',$2,$2,1000,$2 FROM contacts, generate_series(1,10) WHERE account_id=$1 AND name='Bulk'`, [account, new Date(NOON.getTime() - 30 * DAY)]);
      await q(`INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency,variant_id)
        SELECT $1,o.id,'x',1,1000,'INR',($2::uuid[])[1 + ((hashtext(o.id::text) & 65535) + k * 7) % 40] FROM orders o, generate_series(0,2) k WHERE o.account_id=$1 AND o.created_at=$3`,
        [account, list.map((p) => p.variant), new Date(NOON.getTime() - 30 * DAY)]);
      const start = Date.now();
      expect(await runProductPairs(account, NOON)).toBeGreaterThan(40);
      const counted = Date.now() - start;
      expect(await runPickScan(account, TODAY, NOON)).toBe(PICK_LIMITS.perDay);
      const first = new Set(await queued());
      for (const id of first) await nudge(id, 'product_pick', 'skipped', 0);
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='commerce.product_pick'", [account]);
      expect(await runPickScan(account, '20300101', NOON)).toBe(PICK_LIMITS.perDay);
      expect((await queued()).filter((id) => first.has(id))).toEqual([]);
      expect([counted, Date.now() - start - counted].every((ms) => ms < 20_000)).toBe(true);
    });
  });
});
