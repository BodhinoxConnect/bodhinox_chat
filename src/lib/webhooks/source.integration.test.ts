// v3.2-d on PostgreSQL: where a message and a chat came from, read with the real roles and only inside the workspace; the
// public API's `source`; and a chat opened by a reaction. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { encrypt } from '@/lib/whatsapp/encryption';
import { GET as listConversations } from '@/app/api/v1/conversations/route';
import { GET as readConversation } from '@/app/api/v1/conversations/[id]/route';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { conversationSources, EMPTY_WEBHOOK_SOURCE, messageWebhookSource } from './source';

const databases = fixtureDatabaseUrls();
const AD = '120200000000000777';
const codeOf = () => Array.from({ length: 7 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('');

describe.skipIf(!databases)('webhook sources on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  const linkCode = { a: codeOf(), b: codeOf() };
  let linkA = '', linkB = '';
  const one = async (sql: string, params: unknown[]) => (await fixtureOwnerPool().query(sql, params)).rows[0].id as string;
  const chat = async (t: TenantFixture) => {
    const contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Source') RETURNING id",
      [t.accountId, t.users.owner.userId, `9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
    return { contact, conversation: await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
      [t.accountId, t.users.owner.userId, contact, t.whatsappConfigId]) };
  };
  type Chat = Awaited<ReturnType<typeof chat>>;
  const message = async (t: TenantFixture, c: Chat, over: { product?: string; at?: string; sender?: string } = {}) => {
    const wamid = `wamid.${randomUUID()}`;
    return { wamid, id: await one(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,referred_product_retailer_id,created_at)
      VALUES($1,$2,$3,'text','hi',$4,$5,COALESCE($6::timestamptz,now())) RETURNING id`,
    [t.accountId, c.conversation, over.sender ?? 'customer', wamid, over.product ?? null, over.at ?? null]) };
  };
  const referral = (t: TenantFixture, c: Chat, wamid: string, over: { type?: string; source?: string; at?: string } = {}) => one(
    `INSERT INTO ad_referrals(account_id,contact_id,conversation_id,wa_message_id,source_id,source_type,headline,created_at)
     VALUES($1,$2,$3,$4,$5,$6,'Headline seen',COALESCE($7::timestamptz,now())) RETURNING id`,
    [t.accountId, c.contact, c.conversation, wamid, over.source ?? AD, over.type ?? 'ad', over.at ?? null]);
  const attribute = (t: TenantFixture, c: Chat, messageId: string, link: string, at?: string) => one(
    'INSERT INTO chat_link_attributions(account_id,link_id,contact_id,conversation_id,message_id,created_at) VALUES($1,$2,$3,$4,$5,COALESCE($6::timestamptz,now())) RETURNING id',
    [t.accountId, link, c.contact, c.conversation, messageId, at ?? null]);
  const link = (t: TenantFixture, code: string) => one("INSERT INTO chat_links(account_id,code,name) VALUES($1,$2,'Poster') RETURNING id", [t.accountId, code]);
  const adObject = async (t: TenantFixture, name: string) => {
    const pool = fixtureOwnerPool();
    const connection = (await pool.query('SELECT id FROM meta_ad_connections WHERE account_id=$1 LIMIT 1', [t.accountId])).rows[0]?.id
      ?? await one('INSERT INTO meta_ad_connections(account_id,connected_by) VALUES($1,$2) RETURNING id', [t.accountId, t.users.owner.userId]);
    await pool.query("INSERT INTO meta_ad_objects(account_id,connection_id,level,object_id,name) VALUES($1,$2,'ad',$3,$4)", [t.accountId, connection, AD, name]);
  };
  const lookup = (t: TenantFixture, c: Chat, m: { id: string; wamid: string }, linkText: string | null = null) =>
    messageWebhookSource({ accountId: t.accountId, conversationId: c.conversation, messageId: m.id, metaMessageId: m.wamid, linkText });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'source' });
    ({ a, b } = pair);
    linkA = await link(a, linkCode.a);
    linkB = await link(b, linkCode.b);
    await adObject(b, "B's secret ad name");
  });
  beforeEach(() => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled'); }));
  });
  afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) {
      await fixtureOwnerPool().query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await fixtureOwnerPool().query('DELETE FROM meta_ad_objects WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it("uses the headline and none of another workspace's ad, product or link", async () => {
    const c = await chat(a), other = await chat(b);
    const m = await message(a, c), theirs = await message(b, other, { product: 'B-SKU' });
    await referral(a, c, m.wamid);
    // B has an ad with the same Meta id, and A's customer typed the code of B's link.
    expect(await lookup(a, c, m, `Hi (ref ${linkCode.b})`)).toEqual({ ad_id: AD, ad_name: 'Headline seen', product_id: null, chat_link_id: null });
    expect(await lookup(a, other, theirs)).toEqual(EMPTY_WEBHOOK_SOURCE);
    expect((await conversationSources(a.accountId, [other.conversation])).size).toBe(0);
    expect((await conversationSources(b.accountId, [other.conversation])).get(other.conversation)).toMatchObject({ product_id: 'B-SKU' });
  });

  it('finds the link by its code before it is attributed, and by the attribution after', async () => {
    const c = await chat(a), m = await message(a, c);
    expect(await lookup(a, c, m)).toEqual(EMPTY_WEBHOOK_SOURCE);
    expect((await lookup(a, c, m, `Hello (ref ${linkCode.a})`)).chat_link_id).toBe(linkA);
    await attribute(a, c, m.id, linkA);
    expect((await lookup(a, c, m)).chat_link_id).toBe(linkA);
  });

  it('a boosted post is not an ad', async () => {
    const c = await chat(a), m = await message(a, c);
    await referral(a, c, m.wamid, { type: 'post', source: '1_2' });
    expect(await lookup(a, c, m)).toEqual(EMPTY_WEBHOOK_SOURCE);
    expect((await conversationSources(a.accountId, [c.conversation])).size).toBe(0);
  });

  it('gives all four fields, and an ad name longer than 256 characters is cut', async () => {
    await adObject(a, 'N'.repeat(400));
    const c = await chat(a), m = await message(a, c, { product: 'SKU-1' });
    await referral(a, c, m.wamid);
    await attribute(a, c, m.id, linkA);
    const all = { ad_id: AD, ad_name: 'N'.repeat(256), product_id: 'SKU-1', chat_link_id: linkA };
    const found = await lookup(a, c, m);
    expect(found).toEqual(all);
    expect(Object.keys(found)).toEqual(['ad_id', 'ad_name', 'product_id', 'chat_link_id']);
    expect((await conversationSources(a.accountId, [c.conversation])).get(c.conversation)).toEqual(all);
  });

  it('a chat reports how it started: the first ad, link and customer message', async () => {
    const c = await chat(a), plain = await chat(a);
    await message(a, c, { product: 'AGENT', sender: 'agent', at: '2027-01-01T00:00:00Z' });
    const first = await message(a, c, { product: 'FIRST', at: '2027-01-02T00:00:00Z' });
    const later = await message(a, c, { product: 'LATER', at: '2027-01-03T00:00:00Z' });
    await message(a, plain);
    await referral(a, c, later.wamid, { source: '555', at: '2027-01-03T00:00:00Z' });
    await referral(a, c, first.wamid, { source: '444', at: '2027-01-02T00:00:00Z' });
    const second = await link(a, codeOf());
    await attribute(a, c, later.id, second, '2027-01-03T00:00:00Z');
    await attribute(a, c, first.id, linkA, '2027-01-02T00:00:00Z');
    const sources = await conversationSources(a.accountId, [c.conversation, plain.conversation]);
    expect([...sources]).toEqual([[c.conversation, { ad_id: '444', ad_name: 'Headline seen', product_id: 'FIRST', chat_link_id: linkA }]]);
    // A later message without a product question does not take the product of a later one.
    const d = await chat(a);
    await message(a, d, { at: '2027-01-01T00:00:00Z' });
    await message(a, d, { product: 'LATER', at: '2027-01-02T00:00:00Z' });
    expect((await conversationSources(a.accountId, [d.conversation])).size).toBe(0);
  });

  it('public API: `source` on every chat while on, no key at all while off, and a foreign chat stays 404', async () => {
    const c = await chat(a), m = await message(a, c, { product: 'API-SKU' });
    await attribute(a, c, m.id, linkA);
    const foreign = await chat(b);
    await attribute(b, foreign, (await message(b, foreign)).id, linkB);
    const list = async () => (await (await listConversations(apiKeyRequest(a.apiKey, 'GET', '/api/v1/conversations?limit=100'))).json()).data as Record<string, unknown>[];
    const read = (id: string) => readConversation(apiKeyRequest(a.apiKey, 'GET', `/api/v1/conversations/${id}`), { params: Promise.resolve({ id }) });
    const on = await list();
    expect(on.length).toBeGreaterThan(1);
    for (const row of on) expect(Object.keys(row).at(-1)).toBe('source');
    const source = { ad_id: null, ad_name: null, product_id: 'API-SKU', chat_link_id: linkA };
    expect(on.find((row) => row.id === c.conversation)?.source).toEqual(source);
    expect(on.find((row) => row.id === a.conversationId)?.source).toEqual(EMPTY_WEBHOOK_SOURCE);
    expect(JSON.stringify(on)).not.toContain(linkB);
    expect((await (await read(c.conversation)).json()).data.source).toEqual(source);
    expect((await read(foreign.conversation)).status).toBe(404);
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    const off = await list();
    expect(off).toEqual(on.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'source'))));
    expect((await (await read(c.conversation)).json()).data).not.toHaveProperty('source');
  });

  it.each([['', undefined], ['true', EMPTY_WEBHOOK_SOURCE]])('a chat opened by a reaction (switch %j)', async (value, source) => {
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', value);
    const pool = fixtureOwnerPool();
    const endpoint = await one("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://hooks.example.com/r',$3,'{conversation.created}') RETURNING id",
      [a.accountId, a.users.owner.userId, encrypt('whsec_test')]);
    // Provider ids are digits; the fixture's are not.
    const number = { phone_number_id: String(Date.now()), waba_id: `9${Date.now()}` };
    await pool.query('UPDATE whatsapp_config SET phone_number_id=$2, waba_id=$3 WHERE id=$1', [a.whatsappConfigId, number.phone_number_id, number.waba_id]);
    const from = `9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    await processWebhook({ entry: [{ id: number.waba_id, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: number.phone_number_id }, contacts: [{ wa_id: from, profile: { name: 'R' } }],
      messages: [{ id: `wamid.${randomUUID()}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'reaction', reaction: { message_id: 'wamid.none', emoji: '👍' } }],
    } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
    const jobs = (await pool.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery' AND payload->>'endpointId'=$2", [a.accountId, endpoint])).rows;
    expect(jobs).toHaveLength(1);
    const { data } = JSON.parse(jobs[0].payload.payload);
    expect(data).toEqual({ conversation_id: expect.any(String), contact_id: expect.any(String), ...(source ? { source } : {}) });
  });
});
