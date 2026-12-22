// v3.0-h on PostgreSQL: the product a customer asked about is stored once with the message and found only in the
// caller's workspace, for members who can see the message. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { ingestInboundMessage, type IngestInboundInput } from '@/lib/whatsapp/ingest';
import { inquiryProductFor } from './product-inquiry';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, viewerA, ownerB];
const asOwner: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
const asAdmin: TenantContext = { accountId: A, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
const asViewer: TenantContext = { accountId: A, userId: viewerA, role: 'viewer' };
const asB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let numberA = '', contactA = '', conversationA = '', contactB = '', conversationB = '';

const one = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0].id as string;
const number = (account: string, user: string, prefix: string, isDefault: boolean) => one(
  "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',$6) RETURNING id",
  [account, user, `${prefix}${seed}`, `${prefix}9${seed}`, encrypt('test-only-token'), isDefault]);
const catalog = (account: string, config: string, prefix: string) => one(
  'INSERT INTO whatsapp_catalogs(account_id,whatsapp_config_id,catalog_id,name) VALUES($1,$2,$3,$3) RETURNING id', [account, config, `${prefix}${seed}`]);
const product = (account: string, catalogId: string, sku: string, name: string, over: { hidden?: boolean; synced?: string } = {}) => one(
  `INSERT INTO products(account_id,catalog_row_id,retailer_id,name,price_minor,currency,image_url,is_hidden,synced_at)
   VALUES($1,$2,$3,$4,49950,'INR','https://example.invalid/p.jpg',$5,$6::timestamptz) RETURNING id`,
  [account, catalogId, sku, name, over.hidden ?? false, over.synced ?? '2027-01-01T00:00:00Z']);
const inbound = (referredProductRetailerId?: string, over: Partial<IngestInboundInput> = {}): IngestInboundInput => ({
  accountId: A, userId: ownerA, contactId: contactA, conversationId: conversationA, metaMessageId: `wamid.${randomUUID()}`,
  contentType: 'text', contentText: 'Is this available?', mediaUrl: null, mediaType: null, interactiveReplyId: null,
  replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false,
  whatsappConfigId: numberA, referredProductRetailerId, ...over,
});
const ask = async (sku?: string, over: Partial<IngestInboundInput> = {}) => (await ingestInboundMessage(inbound(sku, over))).messageId;
const stored = async (id: string) =>
  (await owner.query('SELECT referred_product_retailer_id AS sku FROM messages WHERE id=$1', [id])).rows[0].sku as string | null;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('asked about this product (v3.0-h) on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Inquiry test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Inquiry A',$2),($3,'Inquiry B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')",
      [A, ownerA, adminA, agentA, viewerA, B, ownerB]);
    numberA = await number(A, ownerA, '61', true);
    const numberA2 = await number(A, ownerA, '62', false);
    const numberB = await number(B, ownerB, '63', true);
    const chat = async (account: string, user: string, config: string, phone: string) => {
      const contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id", [account, user, phone]);
      return [contact, await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
        [account, user, contact, config])];
    };
    [contactA, conversationA] = await chat(A, ownerA, numberA, `9196${seed}`);
    [contactB, conversationB] = await chat(B, ownerB, numberB, `9195${seed}`);
    const main = await catalog(A, numberA, '64'), second = await catalog(A, numberA2, '65'), other = await catalog(B, numberB, '66');
    await product(A, main, 'SHIRT-1', 'Blue shirt');
    await product(A, main, 'SHARED', 'From this number');
    // Synced later, so only the number decides.
    await product(A, second, 'SHARED', 'From the other number', { synced: '2027-02-01T00:00:00Z' });
    await product(A, second, 'SECOND-ONLY', 'Only on the other number');
    await product(A, main, 'GONE', 'Hidden product', { hidden: true });
    await product(B, other, 'ONLY-B', 'Other workspace product');
    await product(B, other, 'SHIRT-1', 'Other workspace shirt', { synced: '2027-03-01T00:00:00Z' });
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('stores the id with the message, and NULL without one', async () => {
    expect(await stored(await ask('SHIRT-1'))).toBe('SHIRT-1');
    expect(await stored(await ask())).toBeNull();
    expect(await stored(await ask(undefined, { referredProductRetailerId: null }))).toBeNull();
  });

  it('a redelivered webhook keeps the first value and queues nothing more', async () => {
    const first = inbound('SHIRT-1');
    const a = await ingestInboundMessage(first);
    const again = await ingestInboundMessage({ ...first, referredProductRetailerId: 'SHARED' });
    expect(a.inserted).toBe(true);
    expect(again).toMatchObject({ messageId: a.messageId, inserted: false });
    expect((await owner.query('SELECT referred_product_retailer_id AS sku FROM messages WHERE conversation_id=$1 AND message_id=$2',
      [conversationA, first.metaMessageId])).rows).toEqual([{ sku: 'SHIRT-1' }]);
    expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`inbound:${a.messageId}`])).rows[0].n).toBe(1);
  });

  it('finds the product of this workspace for every member', async () => {
    const id = await ask('SHIRT-1');
    for (const ctx of [asOwner, asViewer]) {
      expect(await inquiryProductFor(ctx, id)).toEqual({ product: { id: expect.any(String), name: 'Blue shirt', price_minor: 49950, currency: 'INR',
        image_url: 'https://example.invalid/p.jpg' } });
    }
  });

  it("prefers the catalogue of the chat's number, then any of the workspace", async () => {
    expect(await inquiryProductFor(asOwner, await ask('SHARED'))).toMatchObject({ product: { name: 'From this number' } });
    expect(await inquiryProductFor(asOwner, await ask('SECOND-ONLY'))).toMatchObject({ product: { name: 'Only on the other number' } });
  });

  it('still shows a product hidden in the catalogue', async () => {
    expect(await inquiryProductFor(asAgent, await ask('GONE'))).toMatchObject({ product: { name: 'Hidden product' } });
  });

  it("an unknown id and another workspace's product look the same", async () => {
    expect(await inquiryProductFor(asOwner, await ask('NOBODY-HAS-THIS'))).toEqual({ product: null });
    expect(await inquiryProductFor(asOwner, await ask('ONLY-B'))).toEqual({ product: null });
    expect(await inquiryProductFor(asB, await ask('ONLY-B'))).toBe('not_found');
    const inB = await ask('ONLY-B', { accountId: B, userId: ownerB, contactId: contactB, conversationId: conversationB, whatsappConfigId: null });
    expect(await inquiryProductFor(asB, inB)).toMatchObject({ product: { name: 'Other workspace product' } });
    expect(await inquiryProductFor(asOwner, inB)).toBe('not_found');
  });

  it('is not found for a message that is no product question, is deleted, or has no valid id', async () => {
    expect(await inquiryProductFor(asOwner, await ask())).toBe('not_found');
    const agentMessage = await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,referred_product_retailer_id) VALUES($1,$2,'agent','text','x','SHIRT-1') RETURNING id", [A, conversationA]);
    expect(await inquiryProductFor(asOwner, agentMessage)).toBe('not_found');
    // Only the customer can delete a customer message (messages_deleted_in_phone_app_check).
    const deleted = await ask('SHIRT-1');
    await owner.query('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [deleted]);
    expect(await inquiryProductFor(asOwner, deleted)).toBe('not_found');
    expect(await inquiryProductFor(asOwner, 'nope')).toBe('not_found');
    expect(await inquiryProductFor(asOwner, randomUUID())).toBe('not_found');
  });

  it('follows who may see the chat and the message', async () => {
    const id = await ask('SHIRT-1');
    // Assigned to someone else: agents still see unassigned chats in this mode.
    await owner.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conversationA, adminA]);
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    try {
      expect(await inquiryProductFor(asAgent, id)).toBe('not_found');
      expect(await inquiryProductFor(asAdmin, id)).toMatchObject({ product: { name: 'Blue shirt' } });
    } finally {
      await owner.query("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
    expect(await inquiryProductFor(asAgent, id)).toMatchObject({ product: { name: 'Blue shirt' } });
    await owner.query('UPDATE messages SET hidden_at=now(),hidden_by=$2 WHERE id=$1', [id, adminA]);
    expect(await inquiryProductFor(asAgent, id)).toBe('not_found');
    expect(await inquiryProductFor(asViewer, id)).toBe('not_found');
    expect(await inquiryProductFor(asAdmin, id)).toMatchObject({ product: { name: 'Blue shirt' } });
  });
});
