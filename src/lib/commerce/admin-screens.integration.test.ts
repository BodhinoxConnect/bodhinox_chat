import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { listAbandonedCarts, parseAbandonedCursor, reminderState } from '@/lib/commerce/abandoned-carts';
import { loadDiscountUsage } from '@/lib/commerce/discount-usage';
import { loadPackingSlips } from '@/lib/commerce/packing-slips';
import { listShopCustomers, parseCustomerQuery } from '@/lib/commerce/shop-customers';
import { fileUses, prepareShopFileDelete } from '@/lib/commerce/shop-files';

// The store's staff screens on PostgreSQL: abandoned carts, customers, packing slips, discount use and shop files show
// one workspace only, and a file the shop uses is hidden rather than removed.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const account = randomUUID(), other = randomUUID(), owner = randomUUID();
const contact = randomUUID(), product = randomUUID(), variant = randomUUID(), session = randomUUID(), order = randomUUID();
const used = randomUUID(), unused = randomUUID();
const admin = { accountId: account, userId: owner, role: 'admin' as const };
const outsider = { accountId: other, userId: owner, role: 'admin' as const };
const query = (params: Record<string, string> = {}) => parseCustomerQuery(new URLSearchParams(params));
let db: pg.Client;

describe.skipIf(!ownerUrl || !appUrl)('store staff screens on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Screens owner','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Screens shop',$3),($2,'Screens other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps) VALUES($1,'INR',1800),($2,'INR',1800)", [account, other]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Asha','919811111111')", [contact, account, owner]);
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Tulsi drops','published',now())", [product, account]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TUL-60',49900)", [variant, account, product]);
    await q(`INSERT INTO storefront_sessions(id,account_id,token_hash,contact_id,purpose,expires_at,cart)
      VALUES($1,$2,$3,$4,'shop',now() + interval '2 days',$5)`,
    [session, account, createHash('sha256').update(session).digest('hex'), contact, JSON.stringify([{ variant_id: variant, qty: 2 }])]);
    await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,total_minor,status,payment_method,paid_at,customer_note)
      VALUES($1,$2,'storefront',$3,'INR',10000,10000,'paid','online',now(),'Ring the bell')`, [order, account, contact]);
    await q(`INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency) VALUES($1,$2,'Tulsi drops',1,10000,'INR')`, [account, order]);
    for (const [id, name] of [[used, 'used.png'], [unused, 'unused.png']])
      await q(`INSERT INTO media_objects(id,account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,in_library)
        VALUES($1,$2,$3,$4,'chat-media','image/png',10,$5,true)`, [id, account, owner, `screens/${id}.png`, name]);
    await q('INSERT INTO shop_product_images(account_id,product_id,media_id,position) VALUES($1,$2,$3,0)', [account, product, used]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('lists an abandoned cart with its value, only for its workspace', async () => {
    const page = await listAbandonedCarts(admin, null);
    expect(page.carts).toHaveLength(1);
    expect(page.carts[0]).toMatchObject({ value_minor: 99800, recovered: false, reminder: 'none', lines: [{ name: 'Tulsi drops', quantity: 2 }] });
    expect((await listAbandonedCarts(outsider, null)).carts).toEqual([]);
    expect(() => parseAbandonedCursor('1_nope')).toThrow();
    expect(reminderState(['skipped', 'sent'], null, null)).toBe('sent');
    expect(reminderState([], new Date(), 'opted_out')).toBe('skipped');
  });

  it('adds up a customer and searches a masked number by its last digits only', async () => {
    const page = await listShopCustomers(admin, query({ sort: 'spent' }), false);
    expect(page.customers).toEqual([expect.objectContaining({ orders: 1, spent_minor: 10000, average_minor: 10000 })]);
    expect((await listShopCustomers(admin, query({ q: '98111' }), false)).customers).toHaveLength(1);
    expect((await listShopCustomers(admin, query({ q: '919800001111' }), true)).customers).toHaveLength(1);
    expect((await listShopCustomers(outsider, query(), false)).customers).toEqual([]);
    expect(() => query({ sort: 'x' })).toThrow();
    expect(() => query({ cursor: 'x_y' })).toThrow();
  });

  it('prints only the orders of the workspace and counts no discount use elsewhere', async () => {
    expect(await loadPackingSlips(admin, [order])).toEqual([expect.objectContaining({ notes: ['Ring the bell'] })]);
    expect(await loadPackingSlips(outsider, [order])).toEqual([]);
    expect(await loadDiscountUsage(outsider)).toEqual({});
  });

  it('shows where a file is used and keeps a used one stored', async () => {
    expect(await fileUses(admin, used)).toEqual([{ kind: 'product', name: 'Tulsi drops' }]);
    expect(await fileUses(outsider, used)).toEqual([]);
    await expect(prepareShopFileDelete(outsider, unused, { userId: owner, role: 'admin' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(prepareShopFileDelete({ ...admin, role: 'agent' }, used, { userId: randomUUID(), role: 'agent' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(await prepareShopFileDelete(admin, used, { userId: owner, role: 'admin' })).toMatchObject({ outcome: 'hidden' });
    expect((await db.query('SELECT in_library, deleted_at FROM media_objects WHERE id=$1', [used])).rows).toEqual([{ in_library: false, deleted_at: null }]);
    // The link page's own sharing picture counts as used too.
    await db.query('INSERT INTO shop_link_page(account_id,image) VALUES($1,$2)', [account, `media:${unused}`]);
    expect(await fileUses(admin, unused)).toEqual([{ kind: 'link_page', name: '' }]);
    expect(await fileUses(outsider, unused)).toEqual([]);
    // So does the video behind it (backlog 297).
    await db.query('UPDATE shop_link_page SET image=NULL, background_video=$2 WHERE account_id=$1', [account, `media:${used}`]);
    expect((await fileUses(admin, used)).some((use) => use.kind === 'link_page')).toBe(true);
    await db.query('UPDATE shop_link_page SET background_video=NULL WHERE account_id=$1', [account]);
    // So does its gallery (backlog 302); a caption that only mentions the id does not.
    await db.query('UPDATE shop_link_page SET image=NULL, gallery=$2::jsonb WHERE account_id=$1', [account, JSON.stringify([{ id: used, alt: `media:${unused}` }])]);
    expect(await fileUses(admin, unused)).toEqual([]);
    await db.query('UPDATE shop_link_page SET gallery=$2::jsonb WHERE account_id=$1', [account, JSON.stringify([{ id: used, alt: null }, { id: unused, alt: 'Tea' }])]);
    expect(await fileUses(admin, unused)).toEqual([{ kind: 'link_page', name: '' }]);
    await db.query('DELETE FROM shop_link_page WHERE account_id=$1', [account]);
    expect(await prepareShopFileDelete(admin, unused, { userId: owner, role: 'admin' })).toMatchObject({ outcome: 'remove' });
  });
});
