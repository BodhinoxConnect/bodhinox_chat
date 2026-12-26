// WhatsApp Business app coexistence on PostgreSQL (Meta mocked, database real):
// the connect queues exactly one sync job with the connected state and never
// registers; the sync job records Meta's request ids; contacts, history and echoes
// arrive through processWebhook and land only in the workspace that holds the
// number, idempotently, without inbound-action jobs, notifications or a first
// response stamp; an ordinary number and another workspace are never touched.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

const meta = vi.hoisted(() => ({
  exchange: vi.fn(),
  verify: vi.fn(),
  list: vi.fn(),
  coexistence: vi.fn(),
  subscribe: vi.fn(),
  register: vi.fn(),
  smb: vi.fn(),
}));
vi.mock('@/lib/whatsapp/meta-api', async (orig) => ({
  ...(await orig<typeof import('./meta-api')>()),
  exchangeEmbeddedSignupCode: meta.exchange,
  verifyPhoneNumber: meta.verify,
  listWabaPhoneNumbers: meta.list,
  getPhoneNumberCoexistence: meta.coexistence,
  subscribeWabaToApp: meta.subscribe,
  registerPhoneNumber: meta.register,
  requestSmbAppDataSync: meta.smb,
}));

import { connectCoexistenceSignup } from './embedded-signup-connect';
import { runCoexistenceSync } from './coexistence-sync';
import { processWebhook } from './process-webhook';
import { listNumbers } from './numbers';
import { conversationNumberOnPhoneApp } from '@/lib/flows/meta-send';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), ownerB = randomUUID();
const asA = { accountId: accountA, userId: adminA, role: 'admin' } satisfies TenantContext;
const seed = String(Date.now()).slice(-9);
const phoneA = `81${seed}`, phoneB = `82${seed}`, wabaA = `83${seed}`, wabaB = `84${seed}`;
const businessDisplay = `1555${seed.slice(-7)}`;
const customer = `9198${seed.slice(-8)}`, customer2 = `9197${seed.slice(-8)}`;
let owner: pg.Client;

type Body = Parameters<typeof processWebhook>[0];
const delivery = (phoneNumberId: string, field: string, value: Record<string, unknown>): Body => ({
  entry: [{ id: wabaA, changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { display_phone_number: businessDisplay, phone_number_id: phoneNumberId }, ...value } }] }],
}) as unknown as Body;
const ts = (iso: string) => String(Math.floor(Date.parse(iso) / 1000));
const one = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0];
const all = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp Business app coexistence on PostgreSQL', { timeout: 120_000 }, () => {
  let configA: string;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Coexistence test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Coexistence A',$2),($3,'Coexistence B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'owner')", [accountA, adminA, accountB, ownerB]);
    // Workspace B: an ordinary (registered) number.
    await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
       VALUES($1,$2,$3,$4,$5,$6,'connected',now())`,
      [accountB, ownerB, phoneB, wabaB, encrypt('test-only-token-b'), encrypt('test-only-verify')],
    );
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_META_APP_ID = '1234';
    process.env.NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID = '5678';
    process.env.META_APP_SECRET = 'test-only-secret';
    process.env.WHATSAPP_COEXISTENCE_ENABLED = 'true';
    meta.exchange.mockResolvedValue({ accessToken: 'test-only-token-a' });
    meta.verify.mockImplementation(async ({ phoneNumberId }: { phoneNumberId: string }) => ({ id: phoneNumberId, display_phone_number: `+${businessDisplay}`, verified_name: 'Shop' }));
    meta.list.mockResolvedValue([{ id: phoneA }]);
    meta.coexistence.mockResolvedValue({ isOnBizApp: true, platformType: 'CLOUD_API' });
    meta.subscribe.mockResolvedValue(undefined);
    meta.smb.mockImplementation(async ({ syncType }: { syncType: string }) => ({ requestId: `req-${syncType}` }));
  });

  it('refuses while the switch is off, then connects without /register and queues one sync job', async () => {
    process.env.WHATSAPP_COEXISTENCE_ENABLED = '';
    expect(await connectCoexistenceSignup(asA, { code: 'c0', waba_id: wabaA, phone_number_id: phoneA })).toMatchObject({ ok: false, code: 'coexistenceDisabled' });
    expect(await all('SELECT id FROM whatsapp_config WHERE account_id=$1', [accountA])).toEqual([]);

    process.env.WHATSAPP_COEXISTENCE_ENABLED = 'true';
    const result = await connectCoexistenceSignup(asA, { code: 'c1', waba_id: wabaA, phone_number_id: phoneA });
    expect(result).toMatchObject({ ok: true, created: true, pin: null });
    expect(meta.register).not.toHaveBeenCalled();
    const row = await one('SELECT * FROM whatsapp_config WHERE account_id=$1', [accountA]);
    configA = row.id;
    expect(row).toMatchObject({ status: 'connected', coexistence_contacts_sync: 'pending', coexistence_history_sync: 'pending' });
    expect(row.coexistence_onboarded_at).not.toBeNull();
    const jobs = await all("SELECT type, payload, dedupe_key FROM jobs WHERE tenant_id=$1", [accountA]);
    expect(jobs).toEqual([{ type: 'whatsapp.coexistence_sync', payload: { accountId: accountA, configId: configA }, dedupe_key: expect.stringMatching(/^coexistence-sync:/) }]);
    const audit = await all("SELECT action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'whatsapp_number.embedded_signup%'", [accountA]);
    // Both attempts are audited (the refused one and the connect); order is not asserted.
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'whatsapp_number.embedded_signup_failed', metadata: expect.objectContaining({ attempt: 'coexistence', code: 'coexistenceDisabled' }) }),
      expect.objectContaining({ action: 'whatsapp_number.embedded_signup_connected', metadata: expect.objectContaining({ attempt: 'coexistence' }) }),
    ]));
    expect(audit).toHaveLength(2);

    // A second finish of the same onboarding queues nothing more.
    expect(await connectCoexistenceSignup(asA, { code: 'c2', waba_id: wabaA, phone_number_id: phoneA })).toMatchObject({ ok: true, created: false });
    expect(await all('SELECT id FROM jobs WHERE tenant_id=$1', [accountA])).toHaveLength(1);
  });

  it('asks Meta for contacts and history once each and records the request ids', async () => {
    expect(await runCoexistenceSync(accountA, { accountId: accountA, configId: configA })).toEqual({ status: 'ran', contacts: 'requested', history: 'requested' });
    await runCoexistenceSync(accountA, { accountId: accountA, configId: configA });
    expect(meta.smb).toHaveBeenCalledTimes(2);
    expect(await one('SELECT coexistence_contacts_request_id AS c, coexistence_history_request_id AS h FROM whatsapp_config WHERE id=$1', [configA]))
      .toEqual({ c: 'req-smb_app_state_sync', h: 'req-history' });
  });

  it('imports contacts only into the workspace holding the number, without renaming a named contact', async () => {
    await owner.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Chosen name')", [accountA, adminA, customer2]);
    const value = {
      state_sync: [
        { type: 'contact', contact: { full_name: 'Asha Rao', first_name: 'Asha', phone_number: customer }, action: 'add', metadata: { timestamp: ts('2026-12-01T00:00:00Z') } },
        { type: 'contact', contact: { full_name: 'Other name', phone_number: customer2 }, action: 'add', metadata: { timestamp: ts('2026-12-01T00:00:00Z') } },
        { type: 'contact', contact: { full_name: 'Gone', phone_number: customer2 }, action: 'remove', metadata: { timestamp: ts('2026-12-01T00:00:00Z') } },
      ],
    };
    await processWebhook(delivery(phoneA, 'smb_app_state_sync', value));
    await processWebhook(delivery(phoneA, 'smb_app_state_sync', value));
    const contacts = await all('SELECT phone, name FROM contacts WHERE account_id=$1 ORDER BY phone', [accountA]);
    expect(contacts).toEqual(expect.arrayContaining([{ phone: customer, name: 'Asha Rao' }, { phone: customer2, name: 'Chosen name' }]));
    expect(contacts).toHaveLength(2);
    // The same payload for workspace B's ordinary number changes nothing anywhere.
    await processWebhook(delivery(phoneB, 'smb_app_state_sync', value));
    expect(await all('SELECT id FROM contacts WHERE account_id=$1', [accountB])).toEqual([]);
  });

  it('imports history idempotently with no actions, notifications or first response, then tracks progress', async () => {
    const thread = (messages: Record<string, unknown>[]) => ({
      history: [{
        metadata: { phase: 1, chunk_order: 1, progress: 40 },
        threads: [{ id: customer, context: { wa_id: customer }, messages }],
      }],
    });
    const messages = [
      { from: customer, id: `wamid.h1${seed}`, timestamp: ts('2026-10-01T10:00:00Z'), type: 'text', text: { body: 'Is it in stock?' }, history_context: { status: 'READ' } },
      { from: businessDisplay, to: customer, id: `wamid.h2${seed}`, timestamp: ts('2026-10-01T10:05:00Z'), type: 'text', text: { body: 'Yes' }, history_context: { status: 'READ' } },
      { from: customer, id: `wamid.h3${seed}`, timestamp: ts('2026-10-01T10:06:00Z'), type: 'media_placeholder', history_context: { status: 'DELIVERED' } },
    ];
    await processWebhook(delivery(phoneA, 'history', thread(messages)));
    await processWebhook(delivery(phoneA, 'history', thread(messages)));
    const rows = await all(
      `SELECT m.sender_type, m.content_type, m.content_text, m.status, m.coexistence_origin, m.media_url, c.status AS conv_status,
              c.first_responded_at, c.unread_count, c.whatsapp_config_id
         FROM messages m JOIN conversations c ON c.id=m.conversation_id
        WHERE m.account_id=$1 ORDER BY m.created_at`, [accountA]);
    expect(rows.map((r) => [r.sender_type, r.content_type, r.content_text, r.status, r.coexistence_origin])).toEqual([
      ['customer', 'text', 'Is it in stock?', 'delivered', 'history'],
      ['agent', 'text', 'Yes', 'read', 'history'],
      ['customer', 'document', null, 'delivered', 'history'],
    ]);
    expect(rows[0]).toMatchObject({ conv_status: 'closed', first_responded_at: null, whatsapp_config_id: configA });
    expect(Number(rows[0].unread_count ?? 0)).toBe(0);

    // The media chunk (message_echoes under history) fills in the placeholder.
    await processWebhook(delivery(phoneA, 'history', {
      message_echoes: [{ from: customer, to: businessDisplay, id: `wamid.h3${seed}`, timestamp: ts('2026-10-01T10:06:00Z'), type: 'image', image: { id: '7001', mime_type: 'image/jpeg' } }],
    }));
    expect(await one('SELECT content_type, media_url FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, `wamid.h3${seed}`]))
      .toEqual({ content_type: 'image', media_url: '/api/whatsapp/media/7001' });

    // Nothing was queued for automations, flows or AI, and nobody was notified.
    expect((await all('SELECT type FROM jobs WHERE tenant_id=$1', [accountA])).map((j) => j.type)).toEqual(['whatsapp.coexistence_sync']);
    expect(await all('SELECT id FROM notifications WHERE account_id=$1', [accountA])).toEqual([]);

    expect(await one('SELECT coexistence_history_sync AS s, coexistence_history_progress AS p FROM whatsapp_config WHERE id=$1', [configA])).toEqual({ s: 'importing', p: 40 });
    // A late chunk with lower progress never moves it back; 100 completes it; a decline afterwards is ignored.
    await processWebhook(delivery(phoneA, 'history', { history: [{ metadata: { phase: 0, chunk_order: 1, progress: 10 }, threads: [] }] }));
    expect(await one('SELECT coexistence_history_progress AS p FROM whatsapp_config WHERE id=$1', [configA])).toEqual({ p: 40 });
    await processWebhook(delivery(phoneA, 'history', { history: [{ metadata: { phase: 2, chunk_order: 3, progress: 100 }, threads: [] }] }));
    await processWebhook(delivery(phoneA, 'history', { history: [{ errors: [{ code: 2593109, title: 'History sync is turned off' }] }] }));
    expect(await one('SELECT coexistence_history_sync AS s, coexistence_history_progress AS p FROM whatsapp_config WHERE id=$1', [configA])).toEqual({ s: 'complete', p: 100 });

    // Settings shows it (app role, the workspace's own transaction).
    const listed = await withTenant(asA, (tx) => listNumbers(tx, accountA), getPrisma());
    expect(listed.find((n) => n.id === configA)?.coexistence).toMatchObject({ contacts: 'requested', history: 'complete', history_progress: 100 });
  });

  it('stores app echoes as business messages, once, with no actions; B sees none of it', async () => {
    const echo = {
      message_echoes: [{ from: businessDisplay, to: customer, id: `wamid.e1${seed}`, timestamp: ts('2026-12-10T09:00:00Z'), type: 'text', text: { body: 'Sent from the phone' } }],
    };
    await processWebhook(delivery(phoneA, 'smb_message_echoes', echo));
    await processWebhook(delivery(phoneA, 'smb_message_echoes', echo));
    const rows = await all('SELECT sender_type, status, coexistence_origin FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, `wamid.e1${seed}`]);
    expect(rows).toEqual([{ sender_type: 'agent', status: 'sent', coexistence_origin: 'echo' }]);
    const conv = await one("SELECT c.last_message_text, c.last_message_at FROM conversations c JOIN contacts k ON k.id=c.contact_id WHERE c.account_id=$1 AND k.phone=$2", [accountA, customer]);
    expect(conv.last_message_text).toBe('Sent from the phone');

    // An older history message arriving later does not move the preview back.
    await processWebhook(delivery(phoneA, 'history', { history: [{ metadata: { progress: 100 }, threads: [{ id: customer, messages: [
      { from: customer, id: `wamid.h4${seed}`, timestamp: ts('2026-09-01T10:00:00Z'), type: 'text', text: { body: 'Old' } }] }] }] }));
    expect((await one("SELECT c.last_message_text FROM conversations c JOIN contacts k ON k.id=c.contact_id WHERE c.account_id=$1 AND k.phone=$2", [accountA, customer])).last_message_text)
      .toBe('Sent from the phone');

    // A card shared from the phone (A02) keeps its details, and still starts nothing.
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
    await processWebhook(delivery(phoneA, 'smb_message_echoes', { message_echoes: [{ from: businessDisplay, to: customer, id: `wamid.e2${seed}`,
      timestamp: ts('2026-12-10T09:05:00Z'), type: 'contacts', contacts: [{ name: { formatted_name: 'Asha' }, phones: [{ phone: '+91 98765' }] }] }] }));
    expect(await all('SELECT content_type, content_text, interactive_payload FROM messages WHERE account_id=$1 AND message_id=$2', [accountA, `wamid.e2${seed}`]))
      .toEqual([{ content_type: 'interactive', content_text: 'Asha', interactive_payload: { contacts: [{ name: 'Asha', phones: [{ phone: '+91 98765' }] }] } }]);

    // The same echo for workspace B's ordinary number stores nothing.
    await processWebhook(delivery(phoneB, 'smb_message_echoes', echo));
    expect(await all('SELECT id FROM messages WHERE account_id=$1', [accountB])).toEqual([]);
    expect((await all('SELECT type FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]])).map((j) => j.type)).toEqual(['whatsapp.coexistence_sync']);
  });

  it('tells the AI a thread is on a phone-app number, and not for an ordinary number or another workspace', async () => {
    const conv = await one('SELECT c.id FROM conversations c JOIN contacts k ON k.id=c.contact_id WHERE c.account_id=$1 AND k.phone=$2', [accountA, customer]);
    expect(await conversationNumberOnPhoneApp(accountA, conv.id)).toBe(true);

    // Workspace B's ordinary number: a thread on it is not a phone-app thread.
    const configB = (await one('SELECT id FROM whatsapp_config WHERE account_id=$1', [accountB])).id;
    const contactB = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [accountB, ownerB, customer2, 'B customer'])).id;
    const convB = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [accountB, ownerB, contactB, configB])).id;
    expect(await conversationNumberOnPhoneApp(accountB, convB)).toBe(false);
    // B cannot learn anything about A's thread, and a thread with no number of its own uses the default number.
    expect(await conversationNumberOnPhoneApp(accountB, conv.id)).toBe(false);
  });
});
