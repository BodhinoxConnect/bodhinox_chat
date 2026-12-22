// fix-f on PostgreSQL (Meta's HTTP faked, real client): a campaign test send of a marketing template takes Meta's
// marketing route, one intent per number; an unclear answer is that number's error, is never sent again and does not
// stop the other numbers.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The plan gate is covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { getT } from '@/lib/i18n/translate';
import { listNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { sendCampaignTest } from './test-send';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), ownerA = randomUUID();
const asA = { accountId: A, userId: ownerA, role: 'owner' as const };
const seed = String(Date.now()).slice(-7);
const one1 = `+1415${seed.slice(0, 5)}01`, two2 = `+1415${seed.slice(0, 5)}02`;
let db: pg.Client;
const templates: Record<string, string> = {};

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const paths = () => fetchMock.mock.calls.map(([url]) => String(url).split('/').pop());
const run = (template: string, phones = [one1, two2]) => sendCampaignTest(asA, { templateId: templates[template], phones, variables: {} });
const intents = async () => (await db.query('SELECT idempotency_key, status FROM outbound_intents WHERE account_id=$1 ORDER BY created_at, id', [A])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('campaign test sends on the marketing route, on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Test send','test-only-hash')", [ownerA, `${ownerA}@example.invalid`]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Test send A',$2)", [A, ownerA]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, ownerA]);
    await db.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,is_default,marketing_api_enabled,marketing_api_status)
      VALUES($1,$2,$3,$4,$5,'connected',now(),true,true,'ONBOARDED')`, [A, ownerA, `73${seed}`, `83${seed}`, encrypt('test-only-token')]);
    const { rows } = await db.query(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status,header_type) VALUES
      ($1,$2,'test_promo','Marketing','en_US','Our sale is on','APPROVED',NULL),($1,$2,'test_update','Utility','en_US','Your order shipped','APPROVED',NULL),
      ($1,$2,'test_place','Marketing','en_US','Visit us','APPROVED','location') RETURNING id::text, name`, [A, ownerA]);
    for (const row of rows) templates[row.name] = row.id;
  });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
      await db.query('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await db.query('DELETE FROM accounts WHERE id=$1', [A]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [ownerA]);
      await db.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset().mockImplementation(async () => Response.json({ messages: [{ id: `wamid.test.${randomUUID()}` }] }));
    await db.query('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('sends a marketing template to each number on the route, in its own accepted intent', async () => {
    expect(await run('test_promo')).toEqual([{ phone: one1, ok: true }, { phone: two2, ok: true }]);
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    const rows = await intents();
    expect(rows.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    for (const row of rows) expect(row.idempotency_key).toMatch(new RegExp(`^${A}:campaign-test:${templates.test_promo}:[0-9a-f-]{36}:marketing_api$`));
    expect(new Set(rows.map((r) => r.idempotency_key)).size).toBe(2);
  });

  it('a utility template, and any template with the switch off, is sent the normal way with no intent', async () => {
    await run('test_update');
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', undefined);
    await run('test_promo');
    expect(paths()).toEqual(['messages', 'messages', 'messages', 'messages']);
    expect(await intents()).toEqual([]);
  });

  it('a lost answer is that number\'s error after one request, and the other number is still sent', async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    expect(await run('test_promo')).toEqual([
      { phone: one1, ok: false, error: getT('Validation.templateSend')('uncertain'), uncertain: true }, { phone: two2, ok: true },
    ]);
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    expect((await intents()).map((r) => r.status).sort()).toEqual(['accepted', 'unknown']);
    expect((await listNeedsReview(asA)).items).toMatchObject([{ kind: 'other', contact: null, conversation_id: null, can_send_again: false }]);
  });

  it('a sent message whose intent cannot be saved is unclear, without the database text', async () => {
    await db.query(`CREATE OR REPLACE FUNCTION test_send_settle_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'database text'; END $$;
      CREATE TRIGGER test_send_settle_fails BEFORE UPDATE ON outbound_intents FOR EACH ROW WHEN (NEW.account_id='${A}') EXECUTE FUNCTION test_send_settle_fails()`);
    try {
      expect(await run('test_promo', [one1])).toEqual([{ phone: one1, ok: false, error: getT('Validation.templateSend')('uncertain'), uncertain: true }]);
      expect(paths()).toEqual(['marketing_messages']);
    } finally {
      await db.query('DROP TRIGGER test_send_settle_fails ON outbound_intents; DROP FUNCTION test_send_settle_fails()');
    }
  });

  it('a missing value is its own error, not an unclear send: no request and no intent', async () => {
    const [result] = await run('test_place', [one1]);
    expect(result).toMatchObject({ ok: false, error: getT('Validation.templates')('locationValueRequired') });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await intents()).toEqual([]);
  });

  it('an opted-out contact is refused before any request', async () => {
    const phone = `+1415${seed.slice(0, 5)}03`;
    await db.query("INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at) VALUES($1,$2,'Out',$3,now())", [A, ownerA, phone.slice(1)]);
    expect(await run('test_promo', [phone])).toMatchObject([{ phone, ok: false }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await intents()).toEqual([]);
  });
});
