// Backlog 357 on PostgreSQL, through the real roles and worker job: each person of a WhatsApp campaign gets their own recommended
// product, and a person without one is left out.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ whatsapp: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<object>()), sendTemplateMessage: sent.whatsapp }));

import { NO_PICK_SKIP_MESSAGE, PICK_LINK_TOKEN, PICK_TOKEN, SAMPLE_PICK } from '@/lib/commerce/product-picks-config';
import { runProductPairs } from '@/lib/commerce/product-picks';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { broadcastIntentKey } from '@/lib/whatsapp/broadcast-core';
import { encrypt } from '@/lib/whatsapp/encryption';
import { phoneVariants } from '@/lib/whatsapp/phone-utils';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { createCampaign } from './create-campaign';
import { sendCampaignTest } from './test-send';

const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())('a recommended product per person in a campaign on PostgreSQL (backlog 357)', { timeout: 180_000 }, () => {
  let pair: TenantPair, template = '', mug = '', lamp = '', mugVariant = '', lampVariant = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const owner = () => pair.a.users.owner.context;
  const account = () => pair.a.accountId;
  const contact = async () => (await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text',
    [account(), pair.a.users.owner.userId, `P${phones}`, `+9196${seed}${String(phones++).padStart(3, '0')}`]))[0].id as string;
  const product = async (name: string) => {
    const id = randomUUID(), variant = randomUUID();
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,$3,'published',now())", [id, account(), name]);
    await q('INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,$3,$4,25000,false)', [variant, account(), id, `PC-${id.slice(0, 8)}`]);
    return [id, variant];
  };
  const buy = async (contactId: string | null, variants: string[]) => {
    const id = randomUUID();
    await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,total_minor,tax_inclusive,status,priced_at,paid_at,amount_paid_minor)
      VALUES($1,$2,'storefront',$3,'INR',1000,1000,true,'fulfilled',now(),now(),1000)`, [id, account(), contactId]);
    for (const v of variants) await q("INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency,variant_id) VALUES($1,$2,'x',1,1000,'INR',$3)", [account(), id, v]);
  };
  const input = async (contactIds: string[]) => {
    const tag = (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [account(), pair.a.users.owner.userId, randomUUID()]))[0].id as string;
    for (const c of contactIds) await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [account(), c, tag]);
    return { name: `Picks ${randomUUID()}`, templateId: template, audience: { type: 'tags', tagIds: [tag] },
      variables: { '1': { type: 'static' as const, value: PICK_TOKEN }, '2': { type: 'static' as const, value: PICK_LINK_TOKEN } } };
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: account(),
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const row = async (broadcastId: string, contactId: string) => (await q(
    'SELECT status, error_message AS m FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [broadcastId, contactId]))[0] as { status: string; m: string | null };
  const calls = () => sent.whatsapp.mock.calls.map(([args]) => JSON.stringify(args));

  beforeAll(async () => {
    vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
    pair = await createTenantPair({ label: 'picks' });
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [account()]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')",
      [account(), pair.a.users.owner.userId, `test-${account()}`, encrypt('test-only-token')]);
    template = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'pick_text','en','Marketing','APPROVED','For you: {{1}} {{2}}') RETURNING id::text`, [account(), pair.a.users.owner.userId]))[0].id;
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness') ON CONFLICT (account_id) DO UPDATE SET published=true", [account(), `pc-${account().slice(0, 8)}`]);
    [mug, mugVariant] = await product('Mug');
    [lamp, lampVariant] = await product('Lamp');
    for (let i = 0; i < 3; i++) await buy(null, [mugVariant]);
    await buy(null, [lampVariant]);
    await runProductPairs(account());
  });
  beforeEach(() => {
    vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
    sent.whatsapp.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('sends each person their own product, skips the one nothing fits, and "Retry failed" looks again', async () => {
    const [fresh, hasMug, hasBoth] = [await contact(), await contact(), await contact()];
    await buy(hasMug, [mugVariant]);
    await buy(hasBoth, [mugVariant, lampVariant]);
    const { id } = await createCampaign(owner(), await input([fresh, hasMug, hasBoth]));
    await pass(id);
    expect([(await row(id, fresh)).status, (await row(id, hasMug)).status]).toEqual(['sent', 'sent']);
    expect(await row(id, hasBoth)).toEqual({ status: 'failed', m: NO_PICK_SKIP_MESSAGE });
    expect(calls()).toHaveLength(2);
    expect(calls().filter((c) => c.includes('Mug') && c.includes(`/p/${mug}`))).toHaveLength(1);
    expect(calls().filter((c) => c.includes('Lamp') && c.includes(`/p/${lamp}`))).toHaveLength(1);
    expect(calls().join()).not.toContain('{{product_pick');
    const chat = (await q('SELECT content_text AS t FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.contact_id=$1', [hasMug]))[0].t;
    expect(chat).toContain('For you: Lamp');
    const [, chair] = await product('Chair');
    await buy(null, [chair]);
    await runProductPairs(account());
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect((await row(id, hasBoth)).status).toBe('sent');
    expect(calls()).toHaveLength(3);
    expect(calls()[2]).toContain('Chair');
  });

  it('refuses a new campaign and a test with the switch off, and a campaign without an open shop', async () => {
    const campaign = await input([await contact()]);
    const test = { templateId: template, variables: campaign.variables, phones: [`+9196${seed}902`] };
    vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
    await expect(createCampaign(owner(), campaign)).rejects.toThrow('Recommended products are not available');
    await expect(sendCampaignTest(owner(), test)).rejects.toThrow('Recommended products are not available');
    vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account()]);
    await expect(createCampaign(owner(), campaign)).rejects.toThrow('publish it in Commerce first');
    await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account()]);
    expect(sent.whatsapp).not.toHaveBeenCalled();
  });

  it('a campaign made before the switch went off skips everyone instead of sending the placeholder', async () => {
    const c = await contact();
    const { id } = await createCampaign(owner(), await input([c]));
    vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
    await pass(id);
    expect(calls()).toEqual([]);
    expect(await row(id, c)).toEqual({ status: 'failed', m: NO_PICK_SKIP_MESSAGE });
  });

  it('never marks a person as skipped who got it already, or may have, and sends nothing again', async () => {
    const [got, unclear, never] = [await contact(), await contact(), await contact()];
    const { id } = await createCampaign(owner(), await input([got, unclear, never]));
    const rowId = async (c: string) => (await q('SELECT id::text FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [id, c]))[0].id as string;
    const phoneOf = async (c: string) => phoneVariants((await q('SELECT phone FROM contacts WHERE id=$1', [c]))[0].phone.replace('+', ''))[0];
    // A worker that died after the answer, or before it: the intent is there, the row is still pending.
    for (const [c, status, result] of [[got, 'accepted', { messageId: 'wamid.before' }], [unclear, 'dispatching', null]] as const)
      await q('INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,$3,$4)',
        [account(), `${account()}:${broadcastIntentKey(id, await rowId(c), await phoneOf(c))}`, status, result && JSON.stringify(result)]);
    vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
    await pass(id);
    expect(calls()).toEqual([]);
    expect((await row(id, got)).status).toBe('sent');
    expect((await row(id, unclear)).m).not.toBe(NO_PICK_SKIP_MESSAGE);
    expect((await q('SELECT outcome_uncertain_at IS NOT NULL AS u FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [id, unclear]))[0].u).toBe(true);
    expect(await row(id, never)).toEqual({ status: 'failed', m: NO_PICK_SKIP_MESSAGE });
  });

  it('people without a product take no place of the daily limit', async () => {
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', 'true');
    const number = (await q('SELECT id::text FROM whatsapp_config WHERE account_id=$1', [account()]))[0].id as string;
    const none = [await contact(), await contact()], fits = await contact();
    const all = (await q('SELECT v.id::text FROM shop_variants v WHERE v.account_id=$1', [account()])).map((v) => v.id as string);
    for (const c of none) await buy(c, all);
    await q('INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,1)', [account(), number]);
    const { id } = await createCampaign(owner(), { ...await input([...none, fits]), whatsappConfigId: number });
    for (const [i, c] of [...none, fits].entries())
      await q("UPDATE broadcast_recipients SET created_at=now() - interval '1 minute' + $3 * interval '1 second' WHERE broadcast_id=$1 AND contact_id=$2", [id, c, i]);
    // Nothing an earlier test sent counts for today.
    await q("UPDATE broadcast_recipients SET sent_at=sent_at - interval '3 days' WHERE account_id=$1 AND sent_at IS NOT NULL", [account()]);
    await pass(id);
    for (const c of none) expect((await row(id, c)).m).toBe(NO_PICK_SKIP_MESSAGE);
    expect((await row(id, fits)).status).toBe('sent');
    expect((await q('SELECT taken FROM campaign_number_days WHERE whatsapp_config_id=$1', [number]))[0].taken).toBe(1);
    await q('DELETE FROM campaign_number_limits WHERE whatsapp_config_id=$1', [number]);
  });

  it('shows a sample product in a test', async () => {
    const { variables } = await input([]);
    await sendCampaignTest(owner(), { templateId: template, variables, phones: [`+9196${seed}901`] });
    expect(calls().join()).toContain(SAMPLE_PICK.name);
  });
});
