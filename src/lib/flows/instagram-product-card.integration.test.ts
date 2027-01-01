// Backlog 304 on PostgreSQL: "Send a product" in an Instagram flow sends one card made from the shop's product as it is then, refuses what a
// buyer could not buy like the WhatsApp step, and the product's two page texts. Meta is the only fake: the engine, its intents, RLS and grants are real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { duplicateProduct, getShopProduct, listShopProducts, upsertProduct } from '@/lib/commerce/catalogue/products';
import { loadShopProduct } from '@/lib/commerce/public-shop';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { parseDryRunRequest, runDryRun } from './dry-run';
import { dispatchInboundToFlows } from './engine';
import { sendProductCard } from './engine/product-card';
import type { FlowNodeRow, FlowRunRow } from './types';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), adminA = randomUUID(), adminB = randomUUID();
const staffA = { accountId: A, userId: adminA, role: 'admin' as const }, staffB = { accountId: B, userId: adminB, role: 'admin' as const };
const handleA = `p304a-${A.slice(0, 8)}`, handleB = `p304b-${B.slice(0, 8)}`;
const seed = String(Date.now()).slice(-8);
const ENV = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', PRODUCT_CARDS_ENABLED: 'true' };
let owner: pg.Client;
let igAccount = '';
let n = 0;
let sent: Record<string, unknown>[] = [];
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const id = async (sql: string, params: unknown[]) => (await q(sql, params))[0].id as string;

/** A published product with one priced variant per SKU, all in stock. */
async function product(account: string, name: string, skus: string[], stock = 5): Promise<string> {
  const p = await id(`INSERT INTO shop_products(account_id,name,status,content_reviewed_at,slug) VALUES($1,$2,'published',now(),$3) RETURNING id`,
    [account, name, `p-${seed}-${++n}`]);
  for (const [i, sku] of skus.entries()) {
    const v = await id(`INSERT INTO shop_variants(account_id,product_id,sku,price_minor,position,option_values) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [account, p, sku, 50000 + i * 10000, i, JSON.stringify(skus.length > 1 ? { Size: `S${i}` } : {})]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,$3)', [account, v, stock]);
  }
  await q(`INSERT INTO shop_product_images(account_id,product_id,url,position) VALUES($1,$2,'https://cdn.example.test/p.jpg',0)`, [account, p]);
  return p;
}
/** A person writes the keyword of a new flow whose product step has this config; `say` runs when it fails, if there is a Failed path. */
async function run(stepConfig: Record<string, unknown>, failed = false) {
  const k = `${seed}${++n}`;
  const nodes = [
    { node_key: 'start', node_type: 'start', config: { next_node_key: 'card' } },
    { node_key: 'card', node_type: 'send_product', config: { ...stepConfig, next_node_key: 'done', ...(failed ? { failure_next: 'sorry' } : {}) } },
    { node_key: 'sorry', node_type: 'send_message', config: { text: 'Gone, sorry', next_node_key: 'done' } },
    { node_key: 'done', node_type: 'end', config: {} },
  ];
  const trigger = JSON.stringify({ keywords: [`buy${k}`], match_type: 'exact' });
  const flow = await id(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id) VALUES($1,$2,'Card','keyword',$3,'instagram','start') RETURNING id`, [A, adminA, trigger]);
  const version = await id(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,'keyword',$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id`, [A, flow, trigger, JSON.stringify(nodes), adminA]);
  await q("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version, flow]);
  const contact = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [A, adminA, 'Asha', `+9197${k.padStart(10, '0').slice(-10)}`]);
  await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)', [A, contact, igAccount, `96${k}`]);
  const conversation = await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`, [A, adminA, contact, igAccount]);
  const mid = `mid.in.${k}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)", [A, conversation, `buy${k}`, mid]);
  await withJobScope({ accountId: A, role: 'owner' as const }, () => dispatchInboundToFlows({ accountId: A, userId: adminA, contactId: contact, conversationId: conversation,
    message: { kind: 'text', text: `buy${k}`, meta_message_id: mid }, isFirstInboundMessage: true }));
  const [row] = await q('SELECT id, status, end_reason FROM flow_runs WHERE flow_id=$1', [flow]);
  const events = JSON.stringify(await q('SELECT event_type, payload FROM flow_run_events WHERE flow_run_id=$1', [row?.id]));
  return { row, events };
}
const card = (body: Record<string, unknown>) =>
  (body as { message?: { attachment?: { payload?: { elements?: Record<string, unknown>[] } } } }).message?.attachment?.payload?.elements;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('a product card in an Instagram flow', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, user, handle] of [[A, adminA, handleA], [B, adminB, handleB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Cards','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Product cards',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [account]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',500,true)", [account]);
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [account, handle]);
    }
    igAccount = await id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`,
      [A, `83${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], adminA]);
  });
  beforeEach(async () => {
    sent = [];
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== 'graph.instagram.com') throw new Error(`unexpected request to ${url.hostname}`);
      sent.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json({ recipient_id: '1', message_id: `mid.${randomUUID()}` });
    }));
    await q("UPDATE shop_storefronts SET published=true, access_mode='open' WHERE account_id=$1", [A]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('the dry run shows the card that is sent, of a product of this workspace only', async () => {
    const mine = `DRY-${seed}`, theirs = `DRYB-${seed}`;
    await product(A, 'Rose soap', [mine]);
    await product(B, 'Secret soap', [theirs]);
    const shown = async (sku: string) => {
      await run({ product_retailer_id: sku, body_text: 'Old text' });
      const [{ id: flow }] = await q('SELECT id FROM flows WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1', [A]);
      return (await runDryRun(staffA, flow, parseDryRunRequest({ source: 'published' })!)).trace.find((m) => m.nodeKey === 'card');
    };
    expect(await shown(mine)).toMatchObject({ cards: [{ title: 'Rose soap', subtitle: expect.stringContaining('500'), hasImage: true, buttons: [{ label: 'View product' }] }] });
    expect((await shown(theirs))?.cards).toEqual([{ title: theirs, hasImage: false, buttons: [{ label: 'View product' }] }]);
  });

  it('sends picture, name, price and the link as they are now, once, also when the same message is handled again', async () => {
    const sku = `OIL-${seed}`;
    const p = await product(A, 'Old name', [sku]);
    await q("UPDATE shop_products SET name='Face oil' WHERE id=$1", [p]);
    await q('UPDATE shop_variants SET price_minor=129900 WHERE account_id=$1 AND sku=$2', [A, sku]);
    const r = await run({ product_retailer_id: sku, button_text: 'Buy it' });
    const [{ slug }] = await q('SELECT slug FROM shop_products WHERE id=$1', [p]);
    expect(r.row.status).toBe('completed');
    expect(sent).toHaveLength(1);
    expect(card(sent[0])).toEqual([{ title: 'Face oil', subtitle: expect.stringContaining('1,299'), image_url: 'https://cdn.example.test/p.jpg',
      buttons: [{ type: 'web_url', title: 'Buy it', url: `https://app.example.test/s/${handleA}/p/${slug}` }] }]);
    // The job runs again, twice at once: the step's intent answers, and no second card goes out.
    const [row] = await q('SELECT * FROM flow_runs WHERE id=$1', [r.row.id]);
    const node = { node_key: 'card', node_type: 'send_product', config: { product_retailer_id: sku } } as unknown as FlowNodeRow;
    const again = () => withJobScope({ accountId: A, role: 'owner' as const }, () => sendProductCard(row as FlowRunRow, node, `t304:${r.row.id}`));
    const first = await again();
    expect(sent).toHaveLength(2);
    expect(await Promise.all([again(), again()])).toEqual([first, first]);
    expect(sent).toHaveLength(2);
  });

  it('names the button itself when the step has no text, and sends the product of an archived or sold-out size', async () => {
    const p = await product(A, 'Shirt', [`S-${seed}`, `M-${seed}`]);
    await q('UPDATE inventory_levels l SET on_hand=0 FROM shop_variants v WHERE v.id=l.variant_id AND v.sku=$1', [`S-${seed}`]);
    await run({ product_retailer_id: `S-${seed}` });
    expect(card(sent[0])).toMatchObject([{ title: 'Shirt', subtitle: expect.stringContaining('600'), buttons: [{ title: 'View product' }] }]);
    await q("UPDATE shop_variants SET archived_at=now() WHERE product_id=$1 AND sku=$2", [p, `S-${seed}`]);
    await run({ product_retailer_id: `S-${seed}` });
    expect(card(sent[1])).toMatchObject([{ title: 'Shirt' }]);
  });

  it('refuses a sold-out, hidden, deleted or other workspace\'s product and a closed shop, before anything is sent', async () => {
    const sold = `SOLD-${seed}`, hidden = `HID-${seed}`, foreign = `B-${seed}`, fine = `FINE-${seed}`;
    await product(A, 'Sold out', [sold], 0);
    const h = await product(A, 'Hidden', [hidden]);
    await q("UPDATE shop_products SET status='draft' WHERE id=$1", [h]);
    await product(B, 'Theirs', [foreign]);
    await product(A, 'Fine', [fine]);
    for (const sku of [sold, hidden, foreign, 'no-such-sku', '']) {
      const r = await run({ product_retailer_id: sku });
      expect(r.row.status, sku).toBe('failed');
      expect(r.events, sku).toContain('product_not_found');
    }
    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [A]);
    expect((await run({ product_retailer_id: fine })).events).toContain('product_not_found');
    await q("UPDATE shop_storefronts SET published=true, access_mode='password' WHERE account_id=$1", [A]);
    expect((await run({ product_retailer_id: fine })).events).toContain('product_not_found');
    // Only the workspace's usual "passed to our team" text went out, no card.
    expect(sent.filter(card)).toEqual([]);
  });

  it('goes the step\'s Failed path for a sold-out product', async () => {
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    const sku = `FP-${seed}`;
    await product(A, 'Sold out', [sku], 0);
    const r = await run({ product_retailer_id: sku }, true);
    expect(r.row.status).toBe('completed');
    expect(sent.map((b) => (b.message as { text?: string }).text)).toEqual(['Gone, sorry']);
  });

  it('is not available with the switch off, as before', async () => {
    const sku = `OFF-${seed}`;
    await product(A, 'Off', [sku]);
    vi.stubEnv('PRODUCT_CARDS_ENABLED', '');
    const r = await run({ product_retailer_id: sku });
    expect(r.row.status).not.toBe('completed');
    expect(sent).toEqual([]);
  });

  // The two texts of a product page.
  const save = (productId: string | null, body: Record<string, unknown>, who = staffA) =>
    withTenant(who, (tx) => upsertProduct(tx, who.accountId, who.userId, productId, body));

  it('are kept as plain lines, shown on the page, copied with the product, and empty gives the page as before', async () => {
    const made = await save(null, { name: 'Balm', highlights: ' Made by hand \r\n\n<b>Vegan</b>', buy_button_text: ' Get yours ' });
    expect(made).toMatchObject({ highlights: 'Made by hand\n<b>Vegan</b>', buy_button_text: 'Get yours' });
    expect(await withTenant(staffA, (tx) => duplicateProduct(tx, A, adminA, made.id))).toMatchObject({ highlights: 'Made by hand\n<b>Vegan</b>', buy_button_text: 'Get yours' });
    const live = await product(A, 'Cream', [`CRM-${seed}`]);
    expect(await loadShopProduct(handleA, live)).not.toHaveProperty('texts');
    await save(live, { highlights: 'One\nTwo' });
    await q("UPDATE shop_products SET status='published', content_reviewed_at=now() WHERE id=$1", [live]);
    expect((await loadShopProduct(handleA, live))?.texts).toEqual({ highlights: ['One', 'Two'], buyButton: null });
    // Left out: kept. Empty: gone.
    expect(await save(live, { brand: 'X' })).toMatchObject({ highlights: 'One\nTwo' });
    expect(await save(live, { highlights: '' })).toMatchObject({ highlights: null });
  });

  it('refuse what is too long or has control characters', async () => {
    const p = await save(null, { name: 'Limits' });
    for (const [field, value] of [['highlights', 'x'.repeat(301)], ['highlights', 'a\u0007b'], ['highlights', 5], ['buy_button_text', 'x'.repeat(31)], ['buy_button_text', 'a\nb']])
      await expect(save(p.id, { [field as string]: value }), String(field)).rejects.toMatchObject({ code: 'invalid', field });
  });

  it('with the switch off are neither taken nor shown, and a saved one stays', async () => {
    const live = await product(A, 'Soap', [`SOAP-${seed}`]);
    await q("UPDATE shop_products SET highlights='Kept', buy_button_text='Take it' WHERE id=$1", [live]);
    vi.stubEnv('PRODUCT_CARDS_ENABLED', '');
    expect(await loadShopProduct(handleA, live)).not.toHaveProperty('texts');
    expect(await save(live, { highlights: 'New', buy_button_text: null })).toMatchObject({ highlights: 'Kept', buy_button_text: 'Take it' });
  });

  it('stay in their own workspace', async () => {
    const theirs = await product(B, 'Theirs too', [`BT-${seed}`]);
    await expect(save(theirs, { highlights: 'mine' })).rejects.toMatchObject({ code: 'not_found' });
    expect((await withTenant(staffB, (tx) => getShopProduct(tx, B, theirs))).highlights).toBeNull();
  });

  it('the list the step picks from gives each product the SKU of its first priced variant', async () => {
    const p = await product(A, `Listed ${seed}`, [`L1-${seed}`, `L2-${seed}`]);
    const list = (await withTenant(staffA, (tx) => listShopProducts(tx, A, { q: `Listed ${seed}`, status: 'published' }))).products;
    expect(list.map((x) => [x.id, x.sku])).toEqual([[p, `L1-${seed}`]]);
  });
});
