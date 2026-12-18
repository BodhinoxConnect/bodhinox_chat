import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.5-f on PostgreSQL as the worker: which shop items a reply may sell, the card rule (the newest catalogue of the
// conversation's number), the replay-safe cart link, the store-closed fallback, and tenancy. The plan gate itself is
// covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { issueSessionTx, loadSession, seededUuid, updateCartTx } from '@/lib/commerce/storefront';
import { loadRichContext, planReply, type RichContext } from './agent-assets';
import { loadCustomerContextForReply, type SellItem } from './customer-context';
import { activateAiCart, openAiCart, planCommerceReply, type CommerceAction } from './reply-commerce';
import type { AiCart } from './agent-assets';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
const origin = new URL(process.env.APP_URL).origin;

const account = randomUUID(), other = randomUUID(), owner = randomUUID();
const buyer = randomUUID(), legacyBuyer = randomUUID(), foreignBuyer = randomUUID();
const conv = randomUUID(), legacyConv = randomUUID(), foreignConv = randomUUID();
const number = randomUUID(), number2 = randomUUID();
const tee = randomUUID(), mug = randomUUID(), cap = randomUUID(), foreignTee = randomUUID();
const foreignVariant = randomUUID();
const handle = `aisell-${account.slice(0, 8)}`;
let db: pg.Client;

const items = (wants = true, text = 'tee', conversationId = conv) =>
  loadCustomerContextForReply(account, buyer, conversationId, text, '', { photos: false, items: wants });
const context = (list: SellItem[]): RichContext => ({ channel: 'whatsapp', agentId: randomUUID(), assets: [], selling: true, items: list });
const plan = (action: CommerceAction, list: SellItem[], inbound: string) => planCommerceReply({ accountId: account, role: 'owner' },
  { action, context: context(list), text: 'Here you go', allow: { urls: [], origins: [] }, healthWorkspace: false,
    reply: { conversationId: conv, contactId: buyer, inboundMessageId: inbound } }, getWorkerPrisma());
const cartOf = (planned: unknown): AiCart => (planned as { cart: AiCart }).cart;
const jobsFor = async (sessionId: string) =>
  (await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND payload->>'sessionId'=$2", [account, sessionId])).rows[0].n as number;
const revokedAt = async (sessionId: string) =>
  (await db.query('SELECT revoked_at FROM storefront_sessions WHERE id=$1', [sessionId])).rows[0].revoked_at as Date | null;
const sessionsFor = async (inbound: string) =>
  (await db.query('SELECT id::text AS id, cart FROM storefront_sessions WHERE id=$1', [seededUuid(`storefront:ai:${account}:${inbound}`)])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI selling on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'AISELL','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'AISELL shop',$3),($2,'AISELL other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,abandoned_cart_delay_minutes)
      VALUES($1,'INR',true,0,true,30),($2,'INR',true,0,true,30)`, [account, other]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness'),($3,$4,true,'wellness')",
      [account, handle, other, `aisell-o-${other.slice(0, 8)}`]);
    await q(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES
      ($1,$5,'Blue Tee','published',now()),($2,$5,'Mug','published',now()),($3,$5,'Cap','published',now()),($4,$6,'Foreign Tee','published',now())`,
    [tee, mug, cap, foreignTee, account, other]);
    // Blue Tee: sold out first, then four sellable sizes (only three are offered), one archived and one unpriced.
    const soldOut = randomUUID(), archived = randomUUID();
    await q(`INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,option_values,position,track_inventory) VALUES
      ($1,$2,$3,'TEE-XS',49900,'{"Size":"XS"}',0,true),($4,$2,$3,'TEE-OLD',49900,'{"Size":"Old"}',1,false)`, [soldOut, account, tee, archived]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,0)', [account, soldOut]);
    await q('UPDATE shop_variants SET archived_at=now() WHERE id=$1', [archived]);
    await q(`INSERT INTO shop_variants(account_id,product_id,sku,price_minor,option_values,position,track_inventory) VALUES
      ($1,$2,'TEE-M',49900,'{"Size":"M"}',2,false),($1,$2,'TEE-L',54900,'{"Size":"L"}',3,false),($1,$2,'TEE-XL',59900,'{"Size":"XL"}',4,false),
      ($1,$2,'TEE-XXL',59900,'{"Size":"XXL"}',5,false),($1,$2,'TEE-NOPRICE',NULL,'{"Size":"S"}',1,false),
      ($1,$3,'MUG-1',19900,'{"Colour":"Red"}',0,false),($1,$3,'MUG-2',19900,'{"Colour":"Blue"}',1,false),($1,$3,'MUG-3',19900,'{"Colour":"Green"}',2,false),
      ($1,$4,'CAP-1',29900,'{}',0,false),($1,$4,'CAP-2',29900,'{"Colour":"Black"}',1,false)`, [account, tee, mug, cap]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TEE-M',49900)", [foreignVariant, other, foreignTee]);

    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aisell',$5,'connected',true)`, [number, account, owner, `pn-${account.slice(0, 8)}`, encrypt('token-test')]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$3,$4,'Buyer','919800000101'),($2,$5,$4,'Foreign','919800000102'),($6,$3,$4,'Legacy','919800000103')",
      [buyer, foreignBuyer, account, owner, other, legacyBuyer]);
    await q(`INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$3,$4,$5,$6),($2,$3,$4,$7,NULL)`,
      [conv, legacyConv, account, owner, buyer, number, legacyBuyer]);
    // A conversation from before numbers were stored (the insert trigger fills the default number).
    await q('UPDATE conversations SET whatsapp_config_id=NULL WHERE id=$1', [legacyConv]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id) VALUES($1,$2,$3,$4)', [foreignConv, other, owner, foreignBuyer]);
    // The catalogue of the conversation's own number counts: TEE-L is hidden there; TEE-XL is only in another number's.
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aisell',$5,'connected',false)`, [number2, account, owner, `pn2-${account.slice(0, 8)}`, encrypt('token-test')]);
    const oldCatalog = randomUUID(), newCatalog = randomUUID();
    await q(`INSERT INTO whatsapp_catalogs(id,account_id,whatsapp_config_id,catalog_id) VALUES
      ($1,$3,$5,$6),($2,$3,$4,$7)`, [oldCatalog, newCatalog, account, number, number2, `${Date.now()}1`, `${Date.now()}2`]);
    await q(`INSERT INTO products(account_id,catalog_row_id,retailer_id,name,is_hidden) VALUES
      ($1,$2,'TEE-M','Blue Tee M',false),($1,$2,'TEE-L','Blue Tee L',true),($1,$3,'TEE-XL','Blue Tee XL',false),($1,$2,'MUG-1','Mug',false)`,
    [account, newCatalog, oldCatalog]);
  });

  afterAll(async () => {
    if (db) {
      for (const ac of [account, other]) {
        await db.query('DELETE FROM jobs WHERE tenant_id=$1', [ac]).catch(() => undefined);
        await db.query('DELETE FROM accounts WHERE id=$1', [ac]).catch(() => undefined);
      }
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  beforeEach(() => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true');
    vi.stubEnv('AI_SELLING_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('offers only sellable variants, at most 3 per product, with a card only for the newest catalogue of the number', async () => {
    const read = await items();
    expect(read.items.map((i) => [i.id, i.name, i.retailerId])).toEqual([
      ['S1', 'Blue Tee (M)', 'TEE-M'], ['S2', 'Blue Tee (L)', null], ['S3', 'Blue Tee (XL)', null],
    ]);
    expect(read.items[0].productUrl).toBe(`${origin}/s/${handle}/p/${tee}`);
    expect(read.block).toContain('Items you may show as cards or put in a cart (id, item, price):\n- S1 Blue Tee (M): ₹499.00, card\n- S2 Blue Tee (L): ₹549.00\n- S3 Blue Tee (XL): ₹599.00');
    expect(read.block).not.toMatch(/TEE-|XS|XXL|Old/);
    // Six at most over all products; a conversation without a number gets no cards.
    expect((await items(true, 'tee mug cap')).items).toHaveLength(6);
    expect((await items(true, 'tee', legacyConv)).items.every((i) => i.retailerId === null)).toBe(true);
    // Not asked for: no items and the old block.
    const plain = await items(false);
    expect(plain.items).toEqual([]);
    expect(plain.block).not.toContain('Items you may show');
  });

  it('a cart link is one seeded session made only at send time: a replay gives the same link and never resets the cart', async () => {
    const list = (await items()).items;
    const action: CommerceAction = { type: 'cart_link', items: [{ id: 'S1', qty: 2 }, { id: 'S3', qty: 1 }] };
    const first = await plan(action, list, 'wamid.cart-1');
    expect(first).toMatchObject({ kind: 'link', visible: 'Here you go\n[Cart link]' });
    const url = first!.text.split('\n')[1];
    expect(url.startsWith(origin)).toBe(true);
    // Planning only reads.
    expect(await sessionsFor('wamid.cart-1')).toEqual([]);
    await openAiCart(account, cartOf(first), getWorkerPrisma());
    const [session] = await sessionsFor('wamid.cart-1');
    expect(session.cart).toHaveLength(2);
    expect(session.cart).toEqual(expect.arrayContaining([{ variant_id: list[0].variantId, qty: 2 }, { variant_id: list[2].variantId, qty: 1 }]));
    expect(await jobsFor(session.id)).toBe(0);
    await activateAiCart(account, cartOf(first), getWorkerPrisma());
    expect(await jobsFor(session.id)).toBe(1);

    // The customer edits the cart; the same turn planned and opened again finds the same session and leaves the cart alone.
    await withTenant({ accountId: account, role: 'owner' }, async (tx) => {
      const s = (await loadSession(tx, account, session.id))!;
      await updateCartTx(tx, account, session.id, { expectedVersion: s.version, lines: [{ variantId: list[1].variantId, qty: 5 }] });
    }, getWorkerPrisma());
    const again = await plan(action, list, 'wamid.cart-1');
    expect(again!.text).toBe(first!.text);
    await openAiCart(account, cartOf(again), getWorkerPrisma());
    await activateAiCart(account, cartOf(again), getWorkerPrisma());
    expect((await sessionsFor('wamid.cart-1'))[0].cart).toEqual([{ variant_id: list[1].variantId, qty: 5 }]);
    expect(await jobsFor(session.id)).toBe(1);
  });

  it("a cart link that is not sent leaves the customer's earlier shop link live and queues no reminder", async () => {
    const list = (await items()).items;
    const earlier = randomUUID();
    await withTenant({ accountId: account, role: 'owner' }, (tx) => issueSessionTx(tx, account, {
      sessionId: earlier, contactId: buyer, conversationId: conv, whatsappConfigId: number, purpose: 'shop', orderId: null, ttlHours: 24, createdBy: null,
    }), getWorkerPrisma());
    const planned = await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, list, 'wamid.not-sent');
    // Planned but never sent (reply cap, a person took the chat): nothing exists.
    expect(await sessionsFor('wamid.not-sent')).toEqual([]);
    expect(await revokedAt(earlier)).toBeNull();
    // Opened at send time, then Meta refused the text: still no revoke and no reminder.
    await openAiCart(account, cartOf(planned), getWorkerPrisma());
    const id = seededUuid(`storefront:ai:${account}:wamid.not-sent`);
    expect(await revokedAt(earlier)).toBeNull();
    expect(await jobsFor(id)).toBe(0);
    // Once Meta accepted: the earlier link is revoked and the one reminder queued.
    await activateAiCart(account, cartOf(planned), getWorkerPrisma());
    expect(await revokedAt(earlier)).not.toBeNull();
    expect(await revokedAt(id)).toBeNull();
    expect(await jobsFor(id)).toBe(1);
  });

  it('a store with checkout off gives the text with the product links and no session', async () => {
    const list = (await items()).items;
    await db.query('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [account]);
    try {
      const out = await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, list, 'wamid.closed');
      expect(out).toMatchObject({ kind: 'link', text: `Here you go\n${origin}/s/${handle}/p/${tee}` });
      expect(await sessionsFor('wamid.closed')).toEqual([]);
    } finally {
      await db.query('UPDATE commerce_settings SET checkout_enabled=true WHERE account_id=$1', [account]);
    }
  });

  it("another workspace's variant is refused, and a session is invisible to another workspace", async () => {
    const [own] = (await items()).items;
    const forged = { ...own, variantId: foreignVariant };
    const out = await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, [forged], 'wamid.forged');
    expect(out).toMatchObject({ kind: 'link', text: `Here you go\n${own.productUrl}` });
    expect(await sessionsFor('wamid.forged')).toEqual([]);

    await openAiCart(account, cartOf(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, [own], 'wamid.mine')), getWorkerPrisma());
    const id = seededUuid(`storefront:ai:${account}:wamid.mine`);
    expect(await withTenant({ accountId: other, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM storefront_sessions WHERE id=${id}::uuid`, getWorkerPrisma())).toEqual([]);
    expect(await withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM storefront_sessions WHERE id=${id}::uuid`, getWorkerPrisma())).toHaveLength(1);
    // A foreign conversation id is not this workspace's: no session either.
    const stray = await planCommerceReply({ accountId: account, role: 'owner' }, {
      action: { type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, context: context([own]), text: 'Here you go', allow: { urls: [], origins: [] },
      healthWorkspace: false, reply: { conversationId: foreignConv, contactId: buyer, inboundMessageId: 'wamid.stray' },
    }, getWorkerPrisma());
    expect(stray).toMatchObject({ kind: 'link', text: `Here you go\n${own.productUrl}` });
    expect(await sessionsFor('wamid.stray')).toEqual([]);
  });

  it('with the switch or the agent off: no selling context, no plan, no session', async () => {
    const list = (await items()).items;
    const ctx = { accountId: account, role: 'owner' as const };
    const rich = await loadRichContext(ctx, { id: randomUUID(), rich_replies: true, selling: false }, 'whatsapp', getWorkerPrisma());
    expect(rich).not.toHaveProperty('selling');
    const reply = { conversationId: conv, contactId: buyer, inboundMessageId: 'wamid.agent-off' };
    const args = { context: { ...rich!, items: list }, text: 'Here you go', allow: { urls: [], origins: [] }, healthWorkspace: async () => false, reply };
    expect(await planReply(ctx, { ...args, action: { type: 'cart_link', items: [{ id: 'S1', qty: 1 }] } }, getWorkerPrisma())).toBeNull();
    expect(await planReply(ctx, { ...args, action: { type: 'products', title: 'Picks', ids: ['S1'] } }, getWorkerPrisma())).toBeNull();
    expect(await sessionsFor('wamid.agent-off')).toEqual([]);

    vi.stubEnv('AI_SELLING_ENABLED', '');
    expect(await loadRichContext(ctx, { id: randomUUID(), rich_replies: true, selling: true }, 'whatsapp', getWorkerPrisma())).not.toHaveProperty('selling');
    expect(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, list, 'wamid.switch-off')).toBeNull();
    expect(await sessionsFor('wamid.switch-off')).toEqual([]);
  });
});
