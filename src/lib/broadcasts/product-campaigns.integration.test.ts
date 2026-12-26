// Backlog 75 on PostgreSQL, through the real roles, row-level security and worker job: campaigns with product templates.
// Only the call to Meta is replaced, so the request bodies and their number are what would really go out.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { createAdminClient } from '@/lib/data/admin';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { saveFollowups } from '@/lib/commerce/event-followups';
import { saveBrowseSettings, saveCartSeries } from '@/lib/commerce/marketing-settings';
import { getNoticeTemplates, saveNoticeTemplate } from '@/lib/commerce/notice-templates';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleFlowTimer } from '@/lib/flows/engine';
import { validateHookConfig } from '@/lib/integrations/incoming-hooks/store';
import { saveShopifyRule } from '@/lib/integrations/shopify/rules';
import { handleJob } from '@/lib/jobs/handlers';
import { withJobScope } from '@/lib/jobs/scope';
import { getPaymentNudges, savePaymentNudges } from '@/lib/payments/nudge-settings';
import { encrypt } from '@/lib/whatsapp/encryption';
import type { SenderConfigRow } from '@/lib/whatsapp/sender-config';
import { syncTemplatesFromMeta } from '@/lib/whatsapp/template-sync';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { addApiCampaignRecipients, createApiCampaign } from './api-campaign';
import { campaignProductsProblem } from './campaign-products';
import { createCampaign } from './create-campaign';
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
  let answer: (to: string) => Response | Promise<Response>;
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
  /** The Resume button: the real route with a real session. */
  const resume = async (id: string) => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    const response = await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope: 'pending' }), { id });
    return [response.status, (await response.json()).code];
  };
  const alerts = async (id: string) => (await q('SELECT DISTINCT title, body FROM notifications WHERE account_id=$1 AND link=$2', [pair.a.accountId, `/broadcasts/${id}`]));
  const setKind = (name: string, kind: string) => q('UPDATE message_templates SET template_kind=$3 WHERE account_id=$1 AND name=$2', [pair.a.accountId, name, kind]);
  const problem = (id: string, user: FixtureUser = pair.a.users.owner) => withTenant(user.context, (tx) => campaignProductsProblem(tx, user.context.accountId, id));
  const hide = (retailerId: string, hidden: boolean) => q('UPDATE products SET is_hidden=$3 WHERE account_id=$1 AND retailer_id=$2', [pair.a.accountId, retailerId, hidden]);

  /** One sync from Meta with these templates [id, name, button type]; the stored kinds by name. */
  const syncCatalogue = async (templatesInMeta: [id: string, name: string, button: string][]) => {
    const numbers = (await q('SELECT * FROM whatsapp_config WHERE id=$1', [numberA])) as SenderConfigRow[];
    const data = templatesInMeta.map(([id, name, type]) => ({ id: /^9/.test(id) ? id : `${id}-${seed}`, name, language: 'en', status: 'APPROVED', category: 'MARKETING',
      components: [{ type: 'BODY', text: 'Look at this' }, { type: 'BUTTONS', buttons: [{ type, text: 'View' }] }] }));
    const messages = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data })));
    try {
      expect(await syncTemplatesFromMeta({ db: createAdminClient({ accountId: pair.a.accountId, role: 'owner' }), accountId: pair.a.accountId, userId: pair.a.users.owner.userId,
        wabaNumbers: numbers, events: { context: { accountId: pair.a.accountId, role: 'owner' }, worker: true } })).toMatchObject({ total: data.length, errors: [] });
    } finally { vi.stubGlobal('fetch', messages); }
    return Object.fromEntries((await q('SELECT name, template_kind FROM message_templates WHERE account_id=$1 AND name=ANY($2)', [pair.a.accountId, data.map((d) => d.name)])).map((r) => [r.name, r.template_kind]));
  };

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
    for (const [kind, headerType, header] of [['product', null, null], ['product_list', 'text', 'New in'], ['catalog', null, null], ['standard', null, null], ['old', null, null]])
      templates[kind!] = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,template_kind,header_type,header_content,waba_id,meta_template_id)
        VALUES($1,$2,$3,'en','Marketing','APPROVED','Look at this',$4,$5,$6,$7,$8) RETURNING id::text`,
      [a.accountId, a.users.owner.userId, `t_${kind}`, kind === 'old' ? 'standard' : kind, headerType, header, `waba-${a.accountId}`, `${kind}-${seed}`]))[0].id;
  });
  beforeEach(() => {
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    sent.length = 0;
    answer = accept;
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith('/messages')) throw new Error('unexpected request');
      sent.push(JSON.parse(String(init?.body)));
      return answer(sent.at(-1)!.to);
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
      expect(await resume(id)).toEqual([409, 'products_unavailable']);
      expect(await campaign(id)).toMatchObject({ status: 'paused' });
      // Another workspace learns nothing about it.
      expect(await problem(id, pair.b.users.owner)).toBeNull();
    } finally { await hide('MUG', false); }
    expect(await resume(id)).toEqual([202, undefined]);
    await pass(id);
    expect(sent).toHaveLength(2);
    expect(await statuses(id)).toEqual(['sent', 'sent']);
  });

  it('goes on where it stopped when a product is hidden after some people got the message: nobody gets it twice', async () => {
    const id = await create('product', 4, one('MUG'));
    const got: string[] = [];
    // Meta stops the number at the third person, who gets nothing.
    answer = (to) => {
      if (got.length === 2) return Response.json({ error: { message: 'spam rate limit', code: 131048 } }, { status: 400 });
      got.push(to);
      return accept();
    };
    await pass(id);
    expect((await statuses(id)).sort()).toEqual(['pending', 'pending', 'sent', 'sent']);
    expect(await campaign(id)).toEqual({ status: 'paused', pause_reason: 'spam_limit' });
    answer = (to) => { got.push(to); return accept(); };
    sent.length = 0;
    await hide('MUG', true);
    try {
      expect(await resume(id)).toEqual([409, 'products_unavailable']);
      await pass(id);
      expect(sent).toEqual([]);
    } finally { await hide('MUG', false); }
    expect(await resume(id)).toEqual([202, undefined]);
    await pass(id);
    await pass(id);
    expect(await statuses(id)).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect(got).toHaveLength(4);
    expect(new Set(got).size).toBe(4);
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
    await pass(unclear, { scope: 'failed', retryId: randomUUID() }).catch(() => undefined);
    expect(sent).toHaveLength(1);
    // Marked for the review on the campaign page, and the send record stays open.
    expect(await q('SELECT status, outcome_uncertain_at IS NOT NULL AS uncertain FROM broadcast_recipients WHERE broadcast_id=$1', [unclear])).toEqual([{ status: 'failed', uncertain: true }]);
    expect(await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [pair.a.accountId, `%${unclear}%`])).toEqual([{ status: 'unknown' }]);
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

  it('keeps campaigns running whose normal template has a "View catalog" button in Meta: plain, API and A/B version B', async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const plain = await create('old', 1, {});
    const { id: api } = await createApiCampaign(owner(), { name: 'API', templateId: templates.old, whatsappConfigId: numberA });
    const ab = await create('standard', 2, {}, { abTest: { templateId: templates.old, variables: {} } });
    // The daily sync, with the switch on.
    expect(await syncCatalogue([['old', 't_old', 'CATALOG']])).toMatchObject({ t_old: 'standard' });
    expect(sent).toEqual([]);
    await pass(plain);
    expect(await addApiCampaignRecipients(createAdminClient({ accountId: pair.a.accountId, role: 'owner' }), pair.a.accountId, pair.a.users.owner.userId, api,
      [{ to: `+9196${seed}001` }])).toEqual({ accepted: 1, rejected: 0, duplicates: 0 });
    await pass(api);
    await pass(ab);
    expect(sent.map((m) => m.template.name).sort()).toEqual(['t_old', 't_old', 't_old', 't_standard']);
    // As before this feature: Meta shows the button by itself.
    for (const m of sent) expect(m.template.components ?? []).toEqual([]);
    for (const id of [plain, api, ab]) expect(new Set(await statuses(id))).toEqual(new Set(['sent']));
  });

  it('stops a campaign without products for good once its template has a product kind: nothing sent, one true alert, Resume refused', async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const plain = await create('old', 1, {});
    const { id: api } = await createApiCampaign(owner(), { name: 'API', templateId: templates.old, whatsappConfigId: numberA });
    const ab = await create('standard', 2, {}, { abTest: { templateId: templates.old, variables: {} } });
    // Deleted and made again in Meta, or a product template a former sync stored as a normal one.
    await setKind('t_old', 'catalog');
    try {
      for (const id of [plain, ab]) {
        await pass(id);
        expect(await campaign(id)).toEqual({ status: 'paused', pause_reason: 'products_unavailable' });
        expect(new Set(await statuses(id))).toEqual(new Set(['pending']));
        for (let i = 0; i < 2; i++) expect(await resume(id)).toEqual([409, 'products_missing']);
        await pass(id);
        expect(await alerts(id)).toEqual([{ title: 'Campaign paused: no products chosen', body: expect.stringContaining('duplicate the campaign') }]);
      }
      const before = await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [pair.a.accountId]);
      await expect(addApiCampaignRecipients(createAdminClient({ accountId: pair.a.accountId, role: 'owner' }), pair.a.accountId, pair.a.users.owner.userId, api,
        [{ to: `+9196${seed}002` }])).rejects.toMatchObject({ code: 'template_kind_not_allowed', status: 422 });
      expect(await statuses(api)).toEqual([]);
      expect(await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [pair.a.accountId])).toEqual(before);
      expect(sent).toEqual([]);
      expect(await q('SELECT 1 FROM outbound_intents WHERE account_id=$1 AND (idempotency_key LIKE $2 OR idempotency_key LIKE $3)', [pair.a.accountId, `%${plain}%`, `%${ab}%`])).toEqual([]);
    } finally { await setKind('t_old', 'standard'); }
  });

  it('leaves the people of a lost A/B version out of Retry failed when its template has a product kind; the winner goes on', async () => {
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const id = await create('standard', 2, {}, { abTest: { templateId: templates.old, variables: {} } });
    const versions = await q('SELECT id::text AS id, template_name FROM broadcast_variants WHERE broadcast_id=$1', [id]);
    const [winner, loser] = ['t_standard', 't_old'].map((name) => versions.find((v) => v.template_name === name)!.id);
    // One person each, both refused; then the test ended.
    for (const [i, row] of (await q('SELECT id FROM broadcast_recipients WHERE broadcast_id=$1', [id])).entries())
      await q("UPDATE broadcast_recipients SET variant_id=$2, status='failed' WHERE id=$1", [row.id, i ? loser : winner]);
    await q("INSERT INTO broadcast_ab_holdouts(account_id,broadcast_id,hold_percent,metric,wait_hours,split_at,state,winner_variant_id,decided_by,released_at) VALUES($1,$2,20,'read',4,0,'released',$3,'manual',now())", [pair.a.accountId, id, winner]);
    await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [id]);
    await setKind('t_old', 'catalog');
    try {
      await pass(id, { scope: 'failed', retryId: randomUUID() });
      expect(sent.map((s) => s.template.name)).toEqual(['t_standard']);
      expect(await q('SELECT variant_id::text AS v, status FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY status', [id])).toEqual([{ v: loser, status: 'failed' }, { v: winner, status: 'sent' }]);
      expect([(await campaign(id)).status, await alerts(id)]).toEqual(['sent', [{ title: expect.stringMatching(/finished$/), body: '1 sent, 1 failed of 2 recipients.' }]]);
    } finally { await setKind('t_old', 'standard'); }
  });

  it('is refused in a real flow, which takes its Failed path, and in a real rule: nothing sent and nothing left to review', async () => {
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    const { accountId, users: { owner: { userId } } } = pair.a;
    for (const kind of ['product', 'product_list', 'catalog']) {
      const [{ id: contact }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text', [accountId, userId, kind, `+9197${seed}${String(phones++).padStart(3, '0')}`]);
      const [{ id: conversation }] = await q("INSERT INTO conversations(account_id,user_id,contact_id,status,channel,whatsapp_config_id) VALUES($1,$2,$3,'open','whatsapp',$4) RETURNING id::text", [accountId, userId, contact, numberA]);
      const [{ id: flow }] = await q("INSERT INTO flows(account_id,user_id,name,status,trigger_type,entry_node_id,channel_scope) VALUES($1,$2,$3,'active','manual','start','whatsapp') RETURNING id::text", [accountId, userId, kind]);
      for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'first' }], ['done', 'end', {}],
        ['first', 'send_template', { template_name: `t_${kind}`, language: 'en', next_node_key: 'done', failure_next: 'done' }]] as const)
        await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [accountId, flow, key, type, JSON.stringify(cfg)]);
      const [{ id: run }] = await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
        VALUES($1,$2,$3,$4,$5,'active','first',1,now()) RETURNING id::text`, [accountId, flow, userId, contact, conversation]);
      await withJobScope({ accountId, role: 'owner' }, () => handleFlowTimer({ accountId, runId: run, nodeKey: 'first', seq: 1, kind: 'delay' }));
      expect((await q('SELECT status, vars FROM flow_runs WHERE id=$1', [run]))[0]).toMatchObject({ status: 'completed', vars: { last_error_code: 'template_refused' } });

      const [{ id: rule }] = await q("INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,$3,'new_contact_created','{}',true) RETURNING id::text", [accountId, userId, kind]);
      await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_template',$3,0)", [accountId, rule, JSON.stringify({ template_name: `t_${kind}`, language: 'en' })]);
      await withJobScope({ accountId, role: 'owner' }, () => runAutomationsForTrigger({ channel: 'whatsapp', accountId, triggerType: 'new_contact_created', contactId: contact, context: { conversation_id: conversation } }));
      await q('UPDATE automations SET is_active=false WHERE id=$1', [rule]);
      const [log] = await q('SELECT id::text, status FROM automation_logs WHERE automation_id=$1', [rule]);
      expect(log.status).toBe('failed');
      expect(await q('SELECT status, last_error FROM outbound_intents WHERE account_id=$1 AND (idempotency_key LIKE $2 OR idempotency_key LIKE $3)', [accountId, `%flow:${run}:%`, `%automation:${log.id}:%`]))
        .toEqual([{ status: 'failed', last_error: 'Refused before sending' }, { status: 'failed', last_error: 'Refused before sending' }]);
    }
    expect(sent).toEqual([]);
  });

  it('are not offered for payment messages, and no setting that sends later saves one', async () => {
    for (const name of ['COD_TO_PREPAID_ENABLED', 'PAYMENT_REMINDERS_ENABLED', 'CART_REMINDER_SERIES_ENABLED', 'BROWSE_REMINDER_ENABLED']) vi.stubEnv(name, 'true');
    const ctx = { ...owner(), userId: pair.a.users.owner.userId };
    const { accountId } = pair.a;
    const names = (await getPaymentNudges(ctx)).options.map((option) => option.name);
    expect(names).toContain('t_standard');
    expect(names.filter((name) => /product|catalog/.test(name))).toEqual([]);
    const offer = (name: string) => savePaymentNudges(ctx, { cod_prepaid: { enabled: false, percent_bps: 500, valid_hours: 6, template: { name, language: 'en' } } });
    await expect(offer('t_standard')).resolves.toMatchObject({ cod_prepaid: { template: { name: 't_standard' } } });
    const step = { delay_minutes: 60, variable_map: {} };
    for (const name of ['t_product', 't_product_list', 't_catalog']) {
      await expect(offer(name)).rejects.toMatchObject({ code: 'template_not_found' });
      await expect(saveNoticeTemplate(ctx, { kind: 'repeat_purchase', template: { name, language: 'en' } })).rejects.toMatchObject({ code: 'template_not_found' });
      await expect(saveCartSeries(ctx, [{ delay_minutes: null, template_name: name, language: 'en', coupon: null }])).rejects.toMatchObject({ code: 'invalid' });
      await expect(saveBrowseSettings(ctx, { enabled: true, delay_minutes: 60, template: { name, language: 'en' } })).rejects.toMatchObject({ code: 'invalid' });
      await expect(withTenant(ctx, (tx) => saveFollowups(tx, accountId, 'shopify', [{ ...step, template_name: name, template_language: 'en' }]))).rejects.toThrow('template_invalid');
      await expect(withTenant(ctx, (tx) => validateHookConfig(tx, accountId, { name: 'Hook', action: 'send_template', mapping: { phone: 'phone' }, template_name: name, template_language: 'en' })))
        .rejects.toMatchObject({ code: 'template_not_found' });
      await expect(withTenant(ctx, (tx) => saveShopifyRule(tx, accountId, { event: 'order_created', enabled: false, template_name: name, template_language: 'en', ...step }))).rejects.toMatchObject({ reason: 'template_not_found' });
    }
  });

  it('are not offered for order notices and reminders', async () => {
    const names = (await getNoticeTemplates(owner())).options.map((option) => option.name);
    expect(names).toContain('t_standard');
    expect(names.filter((name) => /product|catalog/.test(name))).toEqual([]);
  });

  it('keeps a "View catalog" template as it is stored in the sync; only one first seen with the switch on gets the new kind', async () => {
    const first: Parameters<typeof syncCatalogue>[0] = [['catalog', 't_catalog', 'CATALOG'], ['9001', 'new_catalog', 'CATALOG'], ['9002', 'new_list', 'MPM'], ['9003', 'new_single', 'SPM']];
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    expect(await syncCatalogue(first)).toEqual({ t_catalog: 'catalog', new_catalog: 'standard', new_list: 'product_list', new_single: 'product' });
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    const kinds = { t_catalog: 'catalog', new_catalog: 'standard', later_catalog: 'catalog' };
    // Meta's status event came before the first sync and left a row without a body.
    await q("INSERT INTO message_templates(account_id,user_id,name,language,body_text,waba_id,meta_template_id) VALUES($1,$2,'early_catalog','en','',$3,'9005')", [pair.a.accountId, pair.a.users.owner.userId, `waba-${pair.a.accountId}`]);
    expect(await syncCatalogue([...first, ['9004', 'later_catalog', 'CATALOG'], ['9005', 'early_catalog', 'CATALOG']])).toMatchObject({ ...kinds, early_catalog: 'catalog' });
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', '');
    expect(await syncCatalogue([...first, ['9004', 'later_catalog', 'CATALOG']])).toMatchObject(kinds);
  });

  it('has the two wider checks validated', async () => {
    expect(await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('message_templates_template_kind_check','broadcasts_pause_reason_check') ORDER BY 1`)).toEqual([
      { conname: 'broadcasts_pause_reason_check', convalidated: true }, { conname: 'message_templates_template_kind_check', convalidated: true }]);
  });
});
