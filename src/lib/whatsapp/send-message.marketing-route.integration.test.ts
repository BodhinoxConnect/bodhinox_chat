// fix-f on PostgreSQL (Meta's HTTP faked, real client): a marketing template sent from the inbox or the public API takes
// Meta's marketing route inside one intent of its own, an unclear answer is listed for review and never sent again, and
// every other template is sent exactly as before, with no intent.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ fails: false }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  providerMediaUrl: vi.fn(async (_account: string, url: string) => {
    if (storage.fails) throw new Error('storage down');
    return url;
  }),
}));

import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { listNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from './encryption';
import { phoneVariants } from './phone-utils';
import { sendMessageToConversation, type SendMessageParams } from './send-message';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const asA = { accountId: A, userId: ownerA, role: 'owner' as const };
const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-7);
let owner: pg.Client;
let cfgA: string, cfgB: string;
let seq = 0;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const ok = () => Response.json({ messages: [{ id: `wamid.inbox.${randomUUID()}` }] });
const refused = (status: number, code?: number, message = 'no') => Response.json({ error: { message, ...(code ? { code } : {}) } }, { status });
const timeout = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
const paths = () => fetchMock.mock.calls.map(([url]) => String(url).split('/').pop());
const bodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

async function chat(contact: { phone?: string; bsuid?: string } = {}) {
  const phone = contact.bsuid ? '' : contact.phone ?? `1415${seed}${String(seq++).padStart(2, '0')}`.slice(0, 13);
  const contactId = (await one("INSERT INTO contacts(account_id,user_id,name,phone,wa_user_id) VALUES($1,$2,'Asha',$3,$4) RETURNING id::text",
    [A, ownerA, phone, contact.bsuid ?? null])).id as string;
  const id = (await one(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,channel,status)
    VALUES($1,$2,$3,$4,'whatsapp','open') RETURNING id::text`, [A, ownerA, contactId, cfgA])).id as string;
  return { id, contactId, phone };
}
const send = (conversationId: string, templateName = 'inbox_promo', extra: Partial<SendMessageParams> = {}) =>
  sendMessageToConversation(createAdminClient({ accountId: A, role: 'owner' }), A,
    { conversationId, messageType: 'template', templateName, templateLanguage: 'en_US', ...extra });
const intents = () => all('SELECT account_id::text, idempotency_key, status, result FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
const stored = (conversationId: string) => all('SELECT id::text, message_id, send_route FROM messages WHERE conversation_id=$1', [conversationId]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('inbox templates on the marketing route, on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const worker = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (worker[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Inbox route', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Inbox A',$2),($3,'Inbox B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    const number = async (account: string, user: string, digit: string) => (await one(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,is_default)
       VALUES($1,$2,$3,$4,$5,'connected',now(),true) RETURNING id::text`, [account, user, `7${digit}${seed}`, `8${digit}${seed}`, encrypt('test-only-token')])).id;
    cfgA = await number(A, ownerA, '1');
    cfgB = await number(B, ownerB, '2');
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status,header_type,header_media_url) VALUES
      ($1,$2,'inbox_promo','Marketing','en_US','Our sale is on','APPROVED',NULL,NULL),
      ($1,$2,'inbox_update','Utility','en_US','Your order shipped','APPROVED',NULL,NULL),
      ($1,$2,'inbox_media','Marketing','en_US','Look','APPROVED','image','https://cdn.example.invalid/a.jpg')`, [A, ownerA]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    storage.fails = false;
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.stubGlobal('fetch', fetchMock);
    for (const level of ['warn', 'error', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    fetchMock.mockReset().mockImplementation(async () => ok());
    await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query(`UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_activity_sharing=false, marketing_api_status='ONBOARDED',
      marketing_api_refused_at=NULL, marketing_api_refused_code=NULL WHERE id=ANY($1::uuid[])`, [[cfgA, cfgB]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('a marketing template takes the route once, in one accepted intent, and the message carries it', async () => {
    const { id, phone } = await chat();
    const result = await send(id);
    expect(paths()).toEqual(['marketing_messages']);
    expect(bodies()[0]).toMatchObject({ message_activity_sharing: false });
    expect(await stored(id)).toEqual([{ id: result.messageId, message_id: result.whatsappMessageId, send_route: 'marketing_api' }]);
    const rows = await intents();
    expect(rows).toMatchObject([{ status: 'accepted', account_id: A }]);
    expect(rows[0].idempotency_key).toMatch(new RegExp(`^${A}:inbox-template:${id}:[0-9a-f-]{36}:marketing_api$`));
    expect(JSON.stringify(rows[0].result)).not.toContain(phone); // The intent keeps no phone number.
  });

  it('a public API send takes the route too', async () => {
    const { id } = await chat();
    await send(id, 'inbox_promo', { source: 'api' });
    expect(paths()).toEqual(['marketing_messages']);
    expect(await stored(id)).toMatchObject([{ send_route: 'marketing_api' }]);
  });

  it.each([
    ['a utility template', async () => ({ template: 'inbox_update' })],
    ['a template with no local row', async () => ({ template: 'inbox_unknown' })],
    ['the switch off', async () => { vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', undefined); return {}; }],
    ['the number not turned on', async () => { await owner.query('UPDATE whatsapp_config SET marketing_api_enabled=false WHERE id=$1', [cfgA]); return {}; }],
    ['the account not onboarded', async () => { await owner.query("UPDATE whatsapp_config SET marketing_api_status='ELIGIBLE' WHERE id=$1", [cfgA]); return {}; }],
    ['a business-scoped contact', async () => ({ bsuid: `IN.${seed}123456` })],
  ])('%s is sent the normal way, with no intent', async (_name, arrange) => {
    const { template, bsuid } = await arrange() as { template?: string; bsuid?: string };
    const { id } = await chat({ bsuid });
    const result = await send(id, template);
    expect(Object.keys(result).sort()).toEqual(['messageId', 'whatsappMessageId']);
    expect(paths()).toEqual(['messages']);
    expect(bodies()[0]).not.toHaveProperty('product_policy');
    expect(await intents()).toEqual([]);
    expect(await stored(id)).toMatchObject([{ send_route: null }]);
  });

  it.each([['a timeout', timeout], ['a 500', async () => refused(500, 1)]])('%s is listed for review and never sent again', async (_name, answer) => {
    fetchMock.mockImplementationOnce(answer);
    const { id, contactId } = await chat();
    await expect(send(id)).rejects.toMatchObject({ name: 'SendMessageError', code: 'send_uncertain', status: 409 });
    expect(paths()).toEqual(['marketing_messages']);
    expect(await intents()).toMatchObject([{ status: 'unknown', account_id: A }]);
    expect(await stored(id)).toEqual([]);
    expect((await listNeedsReview(asA)).items).toMatchObject([
      { kind: 'other', reason: 'outcome_unknown', conversation_id: id, contact: { id: contactId }, can_send_again: false },
    ]);
    expect((await listNeedsReview(asB)).items).toEqual([]);
  });

  it.each([['INSERT', 0], ['UPDATE', 1]])('a database error on the intent %s is an unclear send, without the database text', async (operation, requests) => {
    const { id } = await chat();
    await owner.query(`CREATE OR REPLACE FUNCTION test_inbox_intent_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'database text'; END $$;
      CREATE TRIGGER test_inbox_intent_fails BEFORE ${operation} ON outbound_intents FOR EACH ROW WHEN (NEW.account_id='${A}') EXECUTE FUNCTION test_inbox_intent_fails()`);
    try {
      const error = await send(id).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'SendMessageError', code: 'send_uncertain', status: 409 });
      expect(String(error)).not.toContain('database text');
      expect(paths()).toEqual(Array(requests).fill('marketing_messages'));
      for (const level of ['warn', 'error', 'log'] as const) expect(JSON.stringify(vi.mocked(console[level]).mock.calls)).not.toContain('database text');
    } finally {
      await owner.query('DROP TRIGGER test_inbox_intent_fails ON outbound_intents; DROP FUNCTION test_inbox_intent_fails()');
    }
  });

  it('a refused endpoint is sent once the normal way in the same intent', async () => {
    fetchMock.mockImplementationOnce(async () => refused(404));
    const { id } = await chat();
    await send(id);
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(await intents()).toMatchObject([{ status: 'accepted' }]);
    expect(await stored(id)).toMatchObject([{ send_route: null }]);
    expect((await one('SELECT marketing_api_refused_at AS at FROM whatsapp_config WHERE id=$1', [cfgA])).at).not.toBeNull();
  });

  it('a refused endpoint then a timeout is unclear after exactly two requests', async () => {
    fetchMock.mockImplementationOnce(async () => refused(404)).mockImplementationOnce(timeout);
    const { id } = await chat();
    await expect(send(id)).rejects.toMatchObject({ code: 'send_uncertain' });
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(await intents()).toMatchObject([{ status: 'unknown' }]);
  });

  it('the phone-variant retry keeps the route inside the same intent', async () => {
    fetchMock.mockImplementationOnce(async () => refused(400, 131030, '(#131030) Recipient phone number not in allowed list'));
    const { id, contactId, phone } = await chat();
    await send(id);
    const variants = phoneVariants(phone);
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    expect(bodies().map((b) => b.to)).toEqual(variants.slice(0, 2));
    expect(await intents()).toMatchObject([{ status: 'accepted' }]);
    expect((await one('SELECT phone FROM contacts WHERE id=$1', [contactId])).phone).toBe(variants[1]);
    expect(await stored(id)).toMatchObject([{ send_route: 'marketing_api' }]);
  });

  it('any other definite refusal fails as today and needs no review', async () => {
    fetchMock.mockImplementation(async () => refused(400, 131026));
    const { id } = await chat();
    await expect(send(id)).rejects.toMatchObject({ code: 'meta_error', status: 502, metaCode: 131026 });
    expect(paths()).toEqual(['marketing_messages']);
    expect(await intents()).toMatchObject([{ status: 'failed' }]);
    expect((await listNeedsReview(asA)).items).toEqual([]);
  });

  it('a storage failure before the send stays today\'s error, with no request and no intent', async () => {
    storage.fails = true;
    const { id } = await chat();
    await expect(send(id, 'inbox_media')).rejects.toMatchObject({ code: 'meta_error', status: 502 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await intents()).toEqual([]);
    storage.fails = false;
    await send(id, 'inbox_media');
    expect(JSON.stringify(bodies()[0])).toContain('https://cdn.example.invalid/a.jpg');
  });

  it("another workspace's ready number does not open the route here", async () => {
    await owner.query('UPDATE whatsapp_config SET marketing_api_enabled=false WHERE id=$1', [cfgA]);
    const { id } = await chat();
    await send(id);
    expect(paths()).toEqual(['messages']);
    expect(await intents()).toEqual([]);
  });
});
