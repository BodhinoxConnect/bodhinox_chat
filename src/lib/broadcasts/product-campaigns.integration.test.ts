// Backlog 75 on PostgreSQL, through the real roles, row-level security and worker job: campaigns with product templates.
// Only the call to Meta is replaced, so the request bodies and their number are what would really go out.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { createAdminClient } from '@/lib/data/admin';
import { getNoticeTemplates } from '@/lib/commerce/notice-templates';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import type { SenderConfigRow } from '@/lib/whatsapp/sender-config';
import { syncTemplatesFromMeta } from '@/lib/whatsapp/template-sync';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { campaignProductsUnavailable } from './campaign-products';
import { createCampaign } from './create-campaign';
import { unpauseBroadcast } from './pause';
import { sendCampaignTest } from './test-send';

const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())('campaigns with product templates on PostgreSQL (backlog 75)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let numberA = '', numberB = '', foreignNumber = '';
  const catalogA = `1${Date.now()}`;
  const templates: Record<string, string> = {};
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const owner = () => pair.a.users.owner.context;
  /** The bodies Meta would have received, in order. */
  const sent: { to: string; template: { name: string; components: unknown[] } }[] = [];
  let answer: () => Response | Promise<Response>;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });

  const people = async (count: number) => {
    const tag = (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [pair.a.accountId, pair.a.users.owner.userId, randomUUID()]))[0].id as string;
    for (let i = 0; i < count; i++) {
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text',
        [pair.a.accountId, pair.a.users.owner.userId, `P${phones}`, `+9197${seed}${String(phones++).padStart(3, '0')}`]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [pair.a.accountId, id, tag]);
    }
    return tag;
  };
  const one = (id: string) => ({ products: { sections: [{ title: '', productRetailerIds: [id] }] } });
  const create = async (kind: string, count: number, sendExtras: unknown, over: Record<string, unknown> = {}) => (await createCampaign(owner(), {
    name: `Shop ${randomUUID()}`, templateId: templates[kind], audience: { type: 'tags', tagIds: [await people(count)] }, variables: {}, sendExtras, ...over })).id;
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const campaign = async (id: string) => (await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const statuses = async (id: string) => (await q('SELECT status FROM broadcast_recipients WHERE broadcast_id=$1', [id])).map((r) => r.status);
  const hide = (retailerId: string, hidden: boolean) => q('UPDATE products SET is_hidden=$3 WHERE account_id=$1 AND retailer_id=$2', [pair.a.accountId, retailerId, hidden]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'products' });
    const { a, b } = pair;
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    const number = async (tenant: typeof a, name: string, isDefault: boolean) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',$6) RETURNING id::text`, [tenant.accountId, tenant.users.owner.userId, `${name}-${tenant.accountId}`, `waba-${tenant.accountId}`, encrypt('test-only-token'), isDefault]))[0].id as string;
    numberA = await number(a, 'one', true);
    numberB = await number(a, 'two', false);
    foreignNumber = await number(b, 'other', true);
    const catalog = async (accountId: string, config: string, metaId: string, products: [string, string, boolean][]) => {
      const [{ id }] = await q('INSERT INTO whatsapp_catalogs(account_id,whatsapp_config_id,catalog_id) VALUES($1,$2,$3) RETURNING id', [accountId, config, metaId]);
      for (const [retailerId, name, hidden] of products)
        await q("INSERT INTO products(account_id,catalog_row_id,retailer_id,name,description,is_hidden,price_minor,currency) VALUES($1,$2,$3,$4,'secret',$5,49900,'INR')", [accountId, id, retailerId, name, hidden]);
    };
    await catalog(a.accountId, numberA, catalogA, [['TEE', 'Blue tee', false], ['MUG', 'Mug', false], ['OLD', 'Old mug', true]]);
    await catalog(a.accountId, numberB, `2${Date.now()}`, [['CAP', 'Cap', false]]);
    await catalog(b.accountId, foreignNumber, `3${Date.now()}`, [['FOREIGN', 'Foreign', false]]);
    for (const [kind, headerType, header] of [['product', null, null], ['product_list', 'text', 'New in'], ['catalog', null, null], ['standard', null, null]])
      templates[kind!] = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,template_kind,header_type,header_content,waba_id,meta_template_id)
        VALUES($1,$2,$3,'en','Marketing','APPROVED','Look at this',$4,$5,$6,$7,$8) RETURNING id::text`,
      [a.accountId, a.users.owner.userId, `t_${kind}`, kind, headerType, header, `waba-${a.accountId}`, `${kind}-${seed}`]))[0].id;
  });
  beforeEach(() => {
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    sent.length = 0;
    answer = accept;
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith('/messages')) throw new Error('unexpected request');
      sent.push(JSON.parse(String(init?.body)));
      return answer();
    }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('sends each kind once per person with the products and the catalogue of the sending number', async () => {
    const single = await create('product', 2, one('TEE'));
    await pass(single);
    await pass(single);
    expect(await statuses(single)).toEqual(['sent', 'sent']);
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((m) => m.to)).size).toBe(2);
    expect(sent[0].template.components).toEqual([{ type: 'header', parameters: [{ type: 'product', product: { product_retailer_id: 'TEE', catalog_id: catalogA } }] }]);

    sent.length = 0;
    // Turned off meanwhile: a campaign that has its products still goes out.
    const list = await create('product_list', 1, { products: { sections: [{ title: 'Shirts', productRetailerIds: ['TEE'] }, { title: 'Mugs', productRetailerIds: ['MUG'] }] } });
    const full = await create('catalog', 1, one('MUG'));
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    await pass(list);
    await pass(full);
    expect(sent.map((m) => m.template.components)).toEqual([
      [{ type: 'button', sub_type: 'mpm', index: 0, parameters: [{ type: 'action', action: { thumbnail_product_retailer_id: 'TEE', sections: [
        { title: 'Shirts', product_items: [{ product_retailer_id: 'TEE' }] }, { title: 'Mugs', product_items: [{ product_retailer_id: 'MUG' }] }] } }] }],
      [{ type: 'button', sub_type: 'CATALOG', index: 0, parameters: [{ type: 'action', action: { thumbnail_product_retailer_id: 'MUG' } }] }],
    ]);
  });

  it('pauses before anything is sent when a product was hidden meanwhile, and goes on after it is shown again', async () => {
    const id = await create('product', 2, one('MUG'));
    await hide('MUG', true);
    try {
      await pass(id);
      expect(sent).toEqual([]);
      expect(await campaign(id)).toEqual({ status: 'paused', pause_reason: 'products_unavailable' });
      expect(await statuses(id)).toEqual(['pending', 'pending']);
      expect(await withTenant(owner(), (tx) => campaignProductsUnavailable(tx, pair.a.accountId, id))).toBe(true);
      // Another workspace learns nothing about it.
      expect(await withTenant(pair.b.users.owner.context, (tx) => campaignProductsUnavailable(tx, pair.b.accountId, id))).toBe(false);
    } finally { await hide('MUG', false); }
    expect(await withTenant(owner(), (tx) => campaignProductsUnavailable(tx, pair.a.accountId, id))).toBe(false);
    await unpauseBroadcast(owner(), id);
    await pass(id);
    expect(sent).toHaveLength(2);
    expect(await statuses(id)).toEqual(['sent', 'sent']);
  });

  it('sends a refused message again only on Retry failed, once, and never an unclear one', async () => {
    const id = await create('product', 1, one('TEE'));
    answer = () => Response.json({ error: { message: 'refused', code: 131000 } }, { status: 400 });
    await pass(id);
    expect(await statuses(id)).toEqual(['failed']);
    answer = accept;
    const retryId = randomUUID();
    await pass(id, { scope: 'failed', retryId });
    await pass(id, { scope: 'failed', retryId });
    expect(await statuses(id)).toEqual(['sent']);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    sent.length = 0;
    const unclear = await create('product', 1, one('TEE'));
    answer = () => { throw new TypeError('fetch failed'); };
    await pass(unclear).catch(() => undefined);
    answer = accept;
    await pass(unclear).catch(() => undefined);
    expect(sent).toHaveLength(1);
  });

  it('refuses a product that is hidden, of another number or of another workspace, and choices that do not fit the kind', async () => {
    for (const id of ['OLD', 'CAP', 'FOREIGN', 'NONE']) await expect(create('product', 1, one(id))).rejects.toThrow(/not in the catalogue/);
    // From the other number its own product is right, and the default number's is not.
    await create('product', 1, one('CAP'), { whatsappConfigId: numberB });
    await expect(create('product', 1, one('TEE'), { whatsappConfigId: numberB })).rejects.toThrow(/not in the catalogue/);
    await expect(create('product', 1, one('FOREIGN'), { whatsappConfigId: foreignNumber })).rejects.toThrow();
    await expect(create('product', 1, {})).rejects.toThrow(/Choose one product/);
    await expect(create('product_list', 1, one('TEE'))).rejects.toThrow(/title/);
    await expect(create('standard', 1, one('TEE'))).rejects.toThrow(/does not show products/);
    await expect(sendCampaignTest(owner(), { templateId: templates.product, phones: ['+919700000001'], variables: {}, sendExtras: one('TEE') })).rejects.toThrow(/campaign/);
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    await expect(create('product', 1, one('TEE'))).rejects.toThrow(/not available/);
    expect(sent).toEqual([]);
  });

  it('shows the products of the sending number to a member with the campaigns area only', async () => {
    const [{ GET }, shop] = await Promise.all([import('@/app/api/broadcasts/products/route'), import('@/app/api/commerce/products/route')]);
    const get = async (user: FixtureUser, query = '') => callRoute(GET, await signedRequest(user, 'GET', `/api/broadcasts/products${query}`));
    const names = async (response: Response) => (await response.json()).products.map((p: { retailer_id: string }) => p.retailer_id);
    const { agent, viewer } = pair.a.users;
    await setCustomRole(agent, { base: 'agent', access: { campaigns: 'agent' } });
    try {
      const response = await get(agent);
      expect(response.status).toBe(200);
      expect((await response.json()).products).toEqual([
        { id: expect.any(String), retailer_id: 'TEE', name: 'Blue tee', price_minor: 49900, currency: 'INR', image_url: null },
        { id: expect.any(String), retailer_id: 'MUG', name: 'Mug', price_minor: 49900, currency: 'INR', image_url: null }]);
      expect(await names(await get(agent, '?q=mug&hidden=1'))).toEqual(['MUG']);
      expect(await names(await get(agent, `?whatsapp_config_id=${numberB}`))).toEqual(['CAP']);
      expect((await get(agent, `?whatsapp_config_id=${foreignNumber}`)).status).toBe(400);
      expect((await get(agent, '?whatsapp_config_id=x')).status).toBe(400);
      expect((await callRoute(shop.GET, await signedRequest(agent, 'GET', '/api/commerce/products'))).status).toBe(403);
      await setCustomRole(agent, { base: 'agent', access: { shop: 'agent' } });
      expect((await get(agent)).status).toBe(403);
    } finally { await setCustomRole(agent, null); }
    expect((await get(viewer)).status).toBe(403);
    expect(await names(await get(pair.b.users.owner))).toEqual(['FOREIGN']);
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    expect((await get(pair.a.users.owner)).status).toBe(404);
  });

  it('are not offered for order notices and reminders', async () => {
    const names = (await getNoticeTemplates(owner())).options.map((option) => option.name);
    expect(names).toContain('t_standard');
    expect(names.filter((name) => /product|catalog/.test(name))).toEqual([]);
  });

  it('keeps the kind of a catalogue template in the sync after the switch is turned off', async () => {
    const numbers = (await q('SELECT * FROM whatsapp_config WHERE id=$1', [numberA])) as SenderConfigRow[];
    const button = (type: string) => [{ type: 'BODY', text: 'Look at this' }, { type: 'BUTTONS', buttons: [{ type, text: 'View' }] }];
    const row = (id: string, name: string, type: string) => ({ id, name, language: 'en', status: 'APPROVED', category: 'MARKETING', components: button(type) });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [row(`catalog-${seed}`, 't_catalog', 'CATALOG'), row('9001', 'new_catalog', 'CATALOG'), row('9002', 'new_list', 'MPM'), row('9003', 'new_single', 'SPM')] })));
    const sync = async () => {
      expect(await syncTemplatesFromMeta({ db: createAdminClient({ accountId: pair.a.accountId, role: 'owner' }), accountId: pair.a.accountId, userId: pair.a.users.owner.userId,
        wabaNumbers: numbers, events: { context: { accountId: pair.a.accountId, role: 'owner' }, worker: true } })).toMatchObject({ total: 4, errors: [] });
      return Object.fromEntries((await q("SELECT name, template_kind FROM message_templates WHERE account_id=$1 AND (name LIKE 'new_%' OR name='t_catalog')", [pair.a.accountId])).map((r) => [r.name, r.template_kind]));
    };
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    // A catalogue template a flow may be sending stays a normal one until the switch is on.
    expect(await sync()).toEqual({ t_catalog: 'catalog', new_catalog: 'standard', new_list: 'product_list', new_single: 'product' });
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    expect(await sync()).toMatchObject({ t_catalog: 'catalog', new_catalog: 'catalog' });
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    expect(await sync()).toMatchObject({ t_catalog: 'catalog', new_catalog: 'catalog' });
  });

  it('has the two wider checks validated', async () => {
    expect(await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('message_templates_template_kind_check','broadcasts_pause_reason_check') ORDER BY 1`)).toEqual([
      { conname: 'broadcasts_pause_reason_check', convalidated: true }, { conname: 'message_templates_template_kind_check', convalidated: true }]);
  });
});
