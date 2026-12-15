import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

// Meta is the only fake (mocked at the module boundary): rows, RLS, grants, intents and triggers are real.
const h = vi.hoisted(() => ({
  sendOrder: vi.fn<(args: { phoneNumberId: string; to: string; interactive: Record<string, unknown> }) => Promise<{ messageId: string }>>(),
  getConfig: vi.fn<(args: { wabaId: string; name: string }) => Promise<unknown>>(),
}));
vi.mock('@/lib/whatsapp/meta-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/whatsapp/meta-api')>()),
  sendOrderDetailsMessage: h.sendOrder,
  getPaymentConfiguration: h.getConfig,
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { savePaymentProvider } from '../providers';
import { savePayConfig, type PayConfigInput } from './configs';
import { decidePayInChat, loadPayInChatFacts } from './eligibility';
import { WhatsAppPayError } from './errors';
import { requestReference } from './payload';
import { createWhatsAppPayRequest, type ManualPayRequestInput } from './requests';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const asAdminA: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgentA: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asViewerA: TenantContext = { accountId: accountA, userId: viewerA, role: 'viewer' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let configA = '', config2A = '', configB = '', convA = '', convB = '';
let wamids = 0;

const address = { address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' };
const configInput = (patch: Partial<PayConfigInput> = {}): PayConfigInput => ({
  whatsappConfigId: configA, enabled: true, configurationName: 'acme-razorpay', goodsType: 'digital-goods',
  countryOfOrigin: 'India', importerName: 'Acme Traders', importerAddress: address, ...patch,
});
const request = (patch: Partial<ManualPayRequestInput> = {}): ManualPayRequestInput => ({
  accountId: accountA, userId: agentA, role: 'agent', conversationId: convA, clientRequestId: randomUUID(),
  amountMinor: 49_900, message: 'Please pay for your order', manual: true, ...patch,
});
const codeOf = async (promise: Promise<unknown>) => promise.then(() => null, (e) => (e instanceof WhatsAppPayError ? e.code : String(e)));
const rowsFor = async (conversationId: string) => (await owner.query('SELECT * FROM whatsapp_pay_requests WHERE conversation_id=$1', [conversationId])).rows;
const intentCount = async () => Number((await owner.query("SELECT count(*) FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%whatsapp-pay:%'", [accountA])).rows[0].count);
const setPayConfig = (enabled: boolean, status: string, goods = 'digital-goods') => owner.query(
  'UPDATE whatsapp_pay_configs SET enabled=$2,verified_status=$3,goods_type=$4 WHERE account_id=$1 AND whatsapp_config_id=$5',
  [accountA, enabled, status, goods, configA]);

/** A WhatsApp conversation in A on configA with its own contact; the window is open unless told otherwise. */
async function conversation(opts: { window?: 'open' | 'closed' | 'none'; blocked?: boolean; assignee?: string | null } = {}): Promise<string> {
  const contact = randomUUID();
  await owner.query(`INSERT INTO contacts(id,account_id,user_id,name,phone,blocked_at) VALUES($1,$2,$3,'Payer',$4,$5)`,
    [contact, accountA, adminA, `+9198${seed.slice(-6)}${String(++wamids).padStart(2, '0')}`, opts.blocked ? new Date() : null]);
  const conv = (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,status,whatsapp_config_id,assigned_agent_id)
    VALUES($1,$2,$3,'open',$4,$5) RETURNING id`, [accountA, adminA, contact, configA, opts.assignee === undefined ? agentA : opts.assignee])).rows[0].id;
  if ((opts.window ?? 'open') !== 'none') {
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
      VALUES($1,$2,'customer','text','hi',$3,now() - ($4 || ' hours')::interval)`, [accountA, conv, `wamid.in.${seed}.${++wamids}`, opts.window === 'closed' ? '25' : '1']);
  }
  return conv;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp Pay foundation on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'WA Pay test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[adminA, agentA, agent2A, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'WA Pay A',$2),($3,'WA Pay B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')",
      [accountA, adminA, agentA, agent2A, viewerA, accountB, ownerB]);
    const number = async (accountId: string, userId: string, suffix: string, isDefault: boolean) => (await owner.query(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',$6) RETURNING id",
      [accountId, userId, `71${suffix}${seed}`, `72${suffix}${seed}`, encrypt('test-only-token'), isDefault])).rows[0].id as string;
    configA = await number(accountA, adminA, '1', true);
    config2A = await number(accountA, adminA, '2', false);
    configB = await number(accountB, ownerB, '3', true);
    convA = await conversation();
    const contactB = randomUUID();
    await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Payer B',$4)", [contactB, accountB, ownerB, `+9196${seed}`]);
    convB = (await owner.query("INSERT INTO conversations(account_id,user_id,contact_id,status,whatsapp_config_id) VALUES($1,$2,$3,'open',$4) RETURNING id",
      [accountB, ownerB, contactB, configB])).rows[0].id;
    await withTenant(asAdminA, (tx) => savePaymentProvider(tx, accountA, { keyId: 'rzp_test_WaPay123456', keySecret: 'test-only-secret' }));
    await withTenant(asB, (tx) => savePaymentProvider(tx, accountB, { keyId: 'rzp_test_WaPayB65432', keySecret: 'test-only-secret-b' }));
    await owner.query(`INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,importer_name,importer_address,verified_status)
      VALUES($1,$2,true,'acme-razorpay','digital-goods','Acme Traders',$3,'active'),($4,$5,true,'b-razorpay','digital-goods','B Traders',$3,'active')`,
    [accountA, configA, JSON.stringify(address), accountB, configB]);
  });

  beforeEach(() => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
    h.sendOrder.mockReset();
    h.sendOrder.mockImplementation(async () => ({ messageId: `wamid.pay.${seed}.${++wamids}` }));
    h.getConfig.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, agent2A, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('RLS, grants and checks', () => {
    const insertSql = (cols: string, vals: string) => `INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,
      amount_minor,subtotal_minor,items,body_text${cols}) VALUES($1::uuid,$2,$3::uuid,'acme-razorpay','digital-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','x'${vals})`;
    const ref = () => requestReference(accountA, agentA, randomUUID());

    it('both tables force row level security', async () => {
      const rows = (await owner.query("SELECT relname,relforcerowsecurity FROM pg_class WHERE relname IN ('whatsapp_pay_configs','whatsapp_pay_requests') ORDER BY relname")).rows;
      expect(rows).toEqual([{ relname: 'whatsapp_pay_configs', relforcerowsecurity: true }, { relname: 'whatsapp_pay_requests', relforcerowsecurity: true }]);
    });

    it('the app role inserts only a fresh claimed row, never updates or deletes, and stamps the Razorpay key', async () => {
      const reference = ref();
      await withTenant(asAgentA, (tx) => tx.$executeRawUnsafe(insertSql('', ''), accountA, reference, configA));
      const row = (await owner.query('SELECT status,provider_key_id FROM whatsapp_pay_requests WHERE reference_id=$1', [reference])).rows[0];
      expect(row).toEqual({ status: 'claimed', provider_key_id: 'rzp_test_WaPay123456' });
      await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe("UPDATE whatsapp_pay_requests SET status='paid' WHERE reference_id=$1", reference)))
        .rejects.toThrow(/permission denied/);
      await expect(withTenant(asAdminA, (tx) => tx.$executeRawUnsafe('DELETE FROM whatsapp_pay_requests WHERE reference_id=$1', reference)))
        .rejects.toThrow(/permission denied/);
      for (const [cols, vals] of [[',status', ",'sent'"], [',paid_at', ',now()'], [',provider_payment_id', ",'pay_X1'"], [',wa_message_id', ",'wamid.x'"], [',sent_at', ',now()']]) {
        await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe(insertSql(cols, vals), accountA, ref(), configA))).rejects.toThrow(/row-level security/);
      }
      // No number: refused at insert (the column is nullable only so removing a number keeps money records).
      await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe(insertSql('', '').replace('$3::uuid', 'NULL::uuid'), accountA, ref())))
        .rejects.toThrow(/row-level security/);
      await expect(withTenant(asViewerA, (tx) => tx.$executeRawUnsafe(insertSql('', ''), accountA, ref(), configA))).rejects.toThrow(/row-level security/);
      await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe(insertSql('', ''), accountB, ref(), configB))).rejects.toThrow(/row-level security/);
    });

    it('another workspace\'s rows are invisible', async () => {
      const reference = requestReference(accountB, ownerB, randomUUID());
      await withTenant(asB, (tx) => tx.$executeRawUnsafe(insertSql('', ''), accountB, reference, configB));
      const seen = await withTenant(asAgentA, (tx) => tx.$queryRawUnsafe<unknown[]>('SELECT id FROM whatsapp_pay_requests WHERE reference_id=$1', reference));
      expect(seen).toEqual([]);
      const configs = await withTenant(asAgentA, (tx) => tx.$queryRawUnsafe<{ account_id: string }[]>('SELECT account_id::text FROM whatsapp_pay_configs'));
      expect(configs.every((c) => c.account_id === accountA)).toBe(true);
    });

    it('only an admin writes configs; an agent reads them', async () => {
      const read = await withTenant(asAgentA, (tx) => tx.$queryRawUnsafe<unknown[]>('SELECT 1 FROM whatsapp_pay_configs WHERE whatsapp_config_id=$1::uuid', configA));
      expect(read).toHaveLength(1);
      await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe('UPDATE whatsapp_pay_configs SET enabled=false WHERE whatsapp_config_id=$1::uuid', configA)))
        .resolves.toBe(0);
      await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe(`INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,configuration_name,goods_type,importer_name,importer_address)
        VALUES($1::uuid,$2::uuid,'x','digital-goods','x','{}')`, accountA, config2A))).rejects.toThrow(/row-level security/);
      expect(await withTenant(asAdminA, (tx) => tx.$executeRawUnsafe('UPDATE whatsapp_pay_configs SET updated_at=now() WHERE whatsapp_config_id=$1::uuid', configA))).toBe(1);
    });

    it('database checks refuse an amount over Rs 5,00,000, a 36-character reference and a totals mismatch', async () => {
      const base = [accountA, configA];
      const raw = (reference: string, amount: number, subtotal: number) => owner.query(`INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,
        amount_minor,subtotal_minor,items,body_text) VALUES($1,$3,$2,'c','digital-goods','INR',$4,$5,'[{"name":"x"}]','x')`, [...base, reference, amount, subtotal]);
      await expect(raw(ref(), 50_000_001, 50_000_001)).rejects.toThrow(/check constraint/);
      await expect(raw(`${ref()}x`, 100, 100)).rejects.toThrow(/check constraint/);
      await expect(raw(ref(), 200, 100)).rejects.toThrow(/whatsapp_pay_requests_totals_check/);
    });
  });

  describe('sending', () => {
    it('claims the row before Meta is called, then stores the bubble, pauses the bot and accepts the intent', async () => {
      const conv = await conversation();
      let seenInside: unknown = null;
      h.sendOrder.mockImplementationOnce(async (args) => {
        seenInside = (await owner.query('SELECT status FROM whatsapp_pay_requests WHERE conversation_id=$1', [conv])).rows;
        expect(args.interactive).toMatchObject({ type: 'order_details', action: { name: 'review_and_pay' } });
        return { messageId: `wamid.happy.${seed}` };
      });
      const result = await createWhatsAppPayRequest(request({ conversationId: conv }));
      expect(seenInside).toEqual([{ status: 'claimed' }]);
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ outcome: 'created', send: { status: 'sent' }, request: { status: 'sent', amount_minor: 49_900 } });
      const [row] = await rowsFor(conv);
      expect(row).toMatchObject({ status: 'sent', wa_message_id: `wamid.happy.${seed}`, created_by: agentA, configuration_name: 'acme-razorpay', goods_type: 'digital-goods' });
      expect(row.sent_at).not.toBeNull();
      const messages = (await owner.query("SELECT content_type,status,interactive_payload,sender_id FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv])).rows;
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ content_type: 'interactive', status: 'sent', sender_id: agentA,
        interactive_payload: { kind: 'whatsapp_pay', request_id: row.id, status: 'waiting', total_minor: 49_900 } });
      expect((await owner.query('SELECT bot_paused FROM conversations WHERE id=$1', [conv])).rows[0].bot_paused).toBe(true);
      const intents = (await owner.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${row.id}:send`])).rows;
      expect(intents).toEqual([{ status: 'accepted' }]);
    });

    it('a payment status webhook never marks the bubble failed; a delivery failure still does', async () => {
      const conv = await conversation();
      await createWhatsAppPayRequest(request({ conversationId: conv }));
      const [row] = await rowsFor(conv);
      const now = String(Math.floor(Date.now() / 1000));
      await applyProviderStatus(accountA, { id: row.wa_message_id, status: 'failed', timestamp: now, type: 'payment' });
      const status = async () => (await owner.query('SELECT status FROM messages WHERE message_id=$1', [row.wa_message_id])).rows[0].status;
      expect(await status()).toBe('sent');
      await applyProviderStatus(accountA, { id: row.wa_message_id, status: 'failed', timestamp: now, errors: [{ code: 131026, title: 'Undeliverable' }] });
      expect(await status()).toBe('failed');
    });

    it('the same client request id, twice or at once, calls Meta once and returns the same request', async () => {
      const conv = await conversation();
      const input = request({ conversationId: conv });
      const first = await createWhatsAppPayRequest(input);
      const again = await createWhatsAppPayRequest(input);
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(again).toMatchObject({ outcome: 'existing', send: { status: 'sent' }, request: { id: first.request.id } });

      const conv2 = await conversation();
      h.sendOrder.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 300)); return { messageId: `wamid.race.${seed}.${++wamids}` }; });
      const same = request({ conversationId: conv2 });
      const both = await Promise.all([createWhatsAppPayRequest(same), createWhatsAppPayRequest(same)]);
      expect(h.sendOrder).toHaveBeenCalledTimes(2);
      expect(both[0].request.id).toBe(both[1].request.id);
      expect(both.map((r) => r.send.status).sort()).toEqual(expect.arrayContaining(['sent']));
      expect(await rowsFor(conv2)).toHaveLength(1);
    });

    it('a replay after a crash between Meta accepting and the finalize finalizes without a second Meta call', async () => {
      const conv = await conversation();
      const input = request({ conversationId: conv });
      const first = await createWhatsAppPayRequest(input);
      // Simulate the crash: the intent is accepted but the row is still claimed and no bubble was stored.
      await owner.query("UPDATE whatsapp_pay_requests SET status='claimed',wa_message_id=NULL,sent_at=NULL WHERE id=$1", [first.request.id]);
      await owner.query("DELETE FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv]);
      const real = Date.now();
      // A fresh claim is left alone (another attempt may be sending it).
      expect((await createWhatsAppPayRequest(input)).send.status).toBe('uncertain');
      const spy = vi.spyOn(Date, 'now').mockReturnValue(real + 3 * 60_000);
      try {
        const replay = await createWhatsAppPayRequest(input);
        expect(replay).toMatchObject({ outcome: 'existing', send: { status: 'sent' }, request: { id: first.request.id, status: 'sent' } });
      } finally {
        spy.mockRestore();
      }
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect((await owner.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv])).rows[0].n).toBe(1);
    });

    const agentBubbles = async (conv: string) =>
      (await owner.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv])).rows[0].n as number;
    const intentRows = async (id: string) =>
      (await owner.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${id}:send`])).rows;
    /** Sends once, then puts the row back to an interrupted claim (bubble removed; the intent too unless kept). */
    const interruptedClaim = async (conv: string, keepIntent: boolean) => {
      const input = request({ conversationId: conv });
      const first = await createWhatsAppPayRequest(input);
      await owner.query("UPDATE whatsapp_pay_requests SET status='claimed',wa_message_id=NULL,sent_at=NULL WHERE id=$1", [first.request.id]);
      await owner.query("DELETE FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv]);
      if (!keepIntent) await owner.query('DELETE FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${first.request.id}:send`]);
      h.sendOrder.mockClear();
      return { input, id: first.request.id };
    };
    const later = async <T>(fn: () => Promise<T>) => {
      const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60_000);
      try { return await fn(); } finally { spy.mockRestore(); }
    };

    it('a stale claim replayed for another conversation, or after the contact was blocked, never calls Meta', async () => {
      const conv = await conversation();
      const { input, id } = await interruptedClaim(conv, false);
      const other = await conversation();
      const elsewhere = await later(() => createWhatsAppPayRequest({ ...input, conversationId: other }));
      expect(elsewhere).toMatchObject({ outcome: 'existing', send: { status: 'uncertain' }, request: { id, status: 'claimed', conversation_id: conv } });
      expect(await agentBubbles(other)).toBe(0);
      await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=(SELECT contact_id FROM conversations WHERE id=$1)', [conv]);
      const blocked = await later(() => createWhatsAppPayRequest(input));
      expect(blocked).toMatchObject({ send: { status: 'uncertain' }, request: { id, status: 'unknown' } });
      expect(h.sendOrder).not.toHaveBeenCalled();
      expect(await intentRows(id)).toEqual([]);
      expect(await agentBubbles(conv)).toBe(0);
    });

    it('a stale claim that Meta already accepted is finalized even when it could not be sent now', async () => {
      const conv = await conversation();
      const { input, id } = await interruptedClaim(conv, true);
      await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=(SELECT contact_id FROM conversations WHERE id=$1)', [conv]);
      const replay = await later(() => createWhatsAppPayRequest(input));
      expect(replay).toMatchObject({ send: { status: 'sent' }, request: { id, status: 'sent' } });
      expect(h.sendOrder).not.toHaveBeenCalled();
      expect(await agentBubbles(conv)).toBe(1);
    });

    it('a failed finalize after Meta accepted is uncertain, and a later replay finalizes without a second Meta call', async () => {
      const conv = await conversation();
      const fn = `wapay_fail_finalize_${seed}`;
      await owner.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'test finalize failure'; END$$`);
      await owner.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON messages FOR EACH ROW
        WHEN (NEW.conversation_id = '${conv}'::uuid AND NEW.sender_type = 'agent') EXECUTE FUNCTION ${fn}()`);
      const input = request({ conversationId: conv });
      let first: Awaited<ReturnType<typeof createWhatsAppPayRequest>>;
      try {
        first = await createWhatsAppPayRequest(input);
      } finally {
        await owner.query(`DROP TRIGGER ${fn} ON messages`);
        await owner.query(`DROP FUNCTION ${fn}()`);
      }
      expect(first).toMatchObject({ outcome: 'created', send: { status: 'uncertain' }, request: { status: 'claimed' } });
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(await intentRows(first.request.id)).toEqual([{ status: 'accepted' }]);
      expect(await agentBubbles(conv)).toBe(0);
      const replay = await later(() => createWhatsAppPayRequest(input));
      expect(replay).toMatchObject({ send: { status: 'sent' }, request: { id: first.request.id, status: 'sent' } });
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(await agentBubbles(conv)).toBe(1);
    });

    it('Meta refusing the send marks the row rejected, stores nothing and fails the intent', async () => {
      const conv = await conversation();
      h.sendOrder.mockRejectedValueOnce(new MetaApiError('Recipient not allowed', { httpStatus: 400, code: 131009 }));
      const result = await createWhatsAppPayRequest(request({ conversationId: conv }));
      expect(result.send.status).toBe('rejected');
      const [row] = await rowsFor(conv);
      expect(row).toMatchObject({ status: 'rejected', failure_code: 'meta_131009', wa_message_id: null });
      expect((await owner.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conv])).rows[0].n).toBe(0);
      expect((await owner.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${row.id}:send`])).rows).toEqual([{ status: 'failed' }]);
    });

    it('an unclear outcome marks the row unknown and a retry never calls Meta again', async () => {
      const conv = await conversation();
      h.sendOrder.mockRejectedValueOnce(new TypeError('fetch failed'));
      const input = request({ conversationId: conv });
      const result = await createWhatsAppPayRequest(input);
      expect(result.send.status).toBe('uncertain');
      const [row] = await rowsFor(conv);
      expect(row.status).toBe('unknown');
      expect((await owner.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${row.id}:send`])).rows).toEqual([{ status: 'unknown' }]);
      expect((await createWhatsAppPayRequest(input)).send.status).toBe('uncertain');
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
    });
  });

  describe('refusals write nothing', () => {
    const refuses = async (conv: string, expected: string, patch: Partial<ManualPayRequestInput> = {}) => {
      const intents = await intentCount();
      expect(await codeOf(createWhatsAppPayRequest(request({ conversationId: conv, ...patch })))).toBe(expected);
      expect(await rowsFor(conv)).toEqual([]);
      expect(await intentCount()).toBe(intents);
      expect(h.sendOrder).not.toHaveBeenCalled();
    };

    it('closed window, blocked contact, no window at all', async () => {
      await refuses(await conversation({ window: 'closed' }), 'window_closed');
      await refuses(await conversation({ window: 'none' }), 'window_closed');
      await refuses(await conversation({ blocked: true }), 'contact_blocked');
    });

    it('a conversation on another channel', async () => {
      const ig = (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [accountA, `178${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic'], adminA])).rows[0].id;
      const contact = randomUUID();
      await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'IG payer',$4)", [contact, accountA, adminA, `ig-${seed}`]);
      const conv = (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,status,channel,instagram_account_id)
        VALUES($1,$2,$3,'open','instagram',$4) RETURNING id`, [accountA, adminA, contact, ig])).rows[0].id;
      await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)",
        [accountA, conv, `mid.${seed}`]);
      await refuses(conv, 'not_whatsapp');
    });

    it('a disabled, unverified or physical-goods configuration, and Razorpay not connected', async () => {
      const conv = await conversation();
      try {
        await setPayConfig(false, 'active');
        await refuses(conv, 'not_configured');
        for (const status of ['unchecked', 'needs_connecting', 'needs_testing']) {
          await setPayConfig(true, status);
          await refuses(conv, 'config_not_active');
        }
        await setPayConfig(true, 'active', 'physical-goods');
        await refuses(conv, 'needs_shipping_address');
      } finally {
        await setPayConfig(true, 'active');
      }
      await owner.query("DELETE FROM payment_providers WHERE account_id=$1", [accountA]);
      try {
        await refuses(conv, 'razorpay_not_connected');
      } finally {
        await withTenant(asAdminA, (tx) => savePaymentProvider(tx, accountA, { keyId: 'rzp_test_WaPay123456', keySecret: 'test-only-secret' }));
      }
    });

    it('another workspace\'s conversation, and one a restricted agent cannot see, are not found', async () => {
      await refuses(convB, 'conversation_not_found');
      const hidden = await conversation({ assignee: agent2A });
      await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [accountA]);
      try {
        await refuses(hidden, 'conversation_not_found');
        expect(await withTenant(asAgentA, (tx) => loadPayInChatFacts(tx, accountA, hidden))).toBeNull();
      } finally {
        await owner.query('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [accountA]);
      }
    });

    it('with the switch off nothing is written even with an active configuration', async () => {
      vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
      await refuses(await conversation(), 'disabled');
    });
  });

  describe('saving a configuration', () => {
    const eligible = async () => {
      const loaded = await withTenant(asAgentA, (tx) => loadPayInChatFacts(tx, accountA, convA));
      return decidePayInChat({ ...loaded!.facts, currency: 'INR' });
    };
    afterAll(async () => { await setPayConfig(true, 'active'); });

    it('Active is saved active and eligible; Needs_Testing is saved and not eligible', async () => {
      h.getConfig.mockResolvedValueOnce({ status: 'active', provider: 'RazorPay' });
      expect(await savePayConfig(asAdminA, configInput())).toMatchObject({ verified_status: 'active', enabled: true });
      expect(await eligible()).toEqual({ mode: 'pay_in_chat' });
      h.getConfig.mockResolvedValueOnce({ status: 'needs_testing', provider: 'RazorPay' });
      expect(await savePayConfig(asAdminA, configInput())).toMatchObject({ verified_status: 'needs_testing' });
      expect(await eligible()).toEqual({ mode: 'link', reason: 'config_not_active' });
      expect(h.getConfig.mock.calls[0][0]).toMatchObject({ wabaId: `721${seed}`, name: 'acme-razorpay' });
    });

    it('an unknown name is refused (422) and nothing is saved; a network failure saves it unchecked', async () => {
      h.getConfig.mockResolvedValueOnce(null);
      const error = await savePayConfig(asAdminA, configInput({ whatsappConfigId: config2A })).catch((e) => e);
      expect(error).toBeInstanceOf(WhatsAppPayError);
      expect(error).toMatchObject({ code: 'config_not_found', status: 422 });
      h.getConfig.mockRejectedValueOnce(new MetaApiError('Unknown path', { httpStatus: 404, code: 100 }));
      expect(await codeOf(savePayConfig(asAdminA, configInput({ whatsappConfigId: config2A })))).toBe('config_not_found');
      expect((await owner.query('SELECT 1 FROM whatsapp_pay_configs WHERE whatsapp_config_id=$1', [config2A])).rows).toEqual([]);
      h.getConfig.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect(await savePayConfig(asAdminA, configInput({ whatsappConfigId: config2A }))).toMatchObject({ verified_status: 'unchecked', enabled: true });
    });

    it('an expired token, a missing permission, a rate limit or an unknown status saves it unchecked, not "not found"', async () => {
      for (const answer of [
        () => h.getConfig.mockRejectedValueOnce(new MetaApiError('Expired', { httpStatus: 401, code: 190 })),
        () => h.getConfig.mockRejectedValueOnce(new MetaApiError('Permission', { httpStatus: 403, code: 200 })),
        () => h.getConfig.mockRejectedValueOnce(new MetaApiError('Rate limit', { httpStatus: 429, code: 80008 })),
        () => h.getConfig.mockRejectedValueOnce(new MetaApiError('Too many calls', { httpStatus: 400, code: 4 })),
        () => h.getConfig.mockResolvedValueOnce({ status: null, provider: 'RazorPay' }),
      ]) {
        answer();
        expect(await savePayConfig(asAdminA, configInput({ whatsappConfigId: config2A }))).toMatchObject({ verified_status: 'unchecked', enabled: true });
      }
      h.getConfig.mockRejectedValueOnce(new MetaApiError('Invalid parameter', { httpStatus: 400, code: 100 }));
      expect(await codeOf(savePayConfig(asAdminA, configInput({ whatsappConfigId: config2A })))).toBe('config_not_found');
    });

    it('turning it off never calls Meta; agents and other workspaces cannot save', async () => {
      expect(await savePayConfig(asAdminA, configInput({ enabled: false }))).toMatchObject({ enabled: false });
      expect(h.getConfig).not.toHaveBeenCalled();
      expect(await codeOf(savePayConfig(asAdminA, configInput({ whatsappConfigId: configB, enabled: false })))).toBe('number_not_found');
      await expect(savePayConfig(asAgentA, configInput({ enabled: false }))).rejects.toThrow(/row-level security/);
    });
  });
});
