// WhatsApp usernames on PostgreSQL (Tech Provider batch 9). A sender who has
// adopted a username can arrive with only a business-scoped user id (BSUID):
// the contact is keyed on it in the workspace that owns the number, linked to
// an existing phone contact when both ids arrive, moved when Meta rotates the
// BSUID, and never shared across workspaces. A message with neither id is
// counted in the unroutable record, never turned into a row or dropped silently.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { scopeContacts } from '@/lib/contacts/bulk';
import { processWebhook } from './process-webhook';

const webhook = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: webhook.dispatch }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), adminB = randomUUID(), maskedA = randomUUID();
const seed = String(Date.now()).slice(-9);
const numberA = `76${seed}`, numberB = `77${seed}`;
const bsuid = (n: number) => `US.${seed}${n}000${randomUUID().replace(/\D/g, '').slice(0, 6)}`;
let owner: pg.Client;

type Ids = { from?: string; from_user_id?: string; wa_id?: string; user_id?: string; username?: string };
function inbound(number: string, ids: Ids, extra: Record<string, unknown> = {}) {
  const { from, from_user_id, wa_id, user_id, username } = ids;
  return {
    entry: [{ id: `78${seed}`, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '1555', phone_number_id: number },
      contacts: [{ profile: { name: '', ...(username ? { username } : {}) }, ...(wa_id ? { wa_id } : {}), ...(user_id ? { user_id } : {}) }],
      messages: [{ id: `wamid.${randomUUID()}`, ...(from ? { from } : {}), ...(from_user_id ? { from_user_id } : {}),
        timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hello from a username' }, ...extra }],
    } }] }],
  } as unknown as Parameters<typeof processWebhook>[0];
}
const contactsOf = async (accountId: string, where: string, value: string) =>
  (await owner.query(`SELECT id, phone, wa_user_id, wa_username FROM contacts WHERE account_id=$1 AND ${where}=$2`, [accountId, value])).rows;
const messagesOf = async (contactId: string) =>
  (await owner.query('SELECT count(*)::int AS n FROM messages m JOIN conversations v ON v.id=m.conversation_id WHERE v.contact_id=$1', [contactId])).rows[0].n as number;

const connect = (as: TenantContext, number: string, waba: string) =>
  withTenant(as, (tx) => tx.whatsapp_config.create({
    data: { account_id: as.accountId, user_id: as.userId!, phone_number_id: number, waba_id: waba, access_token: encrypt('test-only-token'), status: 'connected' },
    select: { id: true },
  }));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp usernames: contacts keyed on the BSUID', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await getPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Usernames test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, adminB, maskedA]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Usernames A',$2),($3,'Usernames B',$4)", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,'agent',true)", [accountA, maskedA]);
    await connect({ accountId: accountA, userId: adminA, role: 'admin' }, numberA, `79${seed}1`);
    await connect({ accountId: accountB, userId: adminB, role: 'admin' }, numberB, `79${seed}2`);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM whatsapp_unroutable_webhooks WHERE phone_number_id=ANY($1::text[])', [[numberA, numberB]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, adminB, maskedA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a BSUID-only sender gets one phone-less contact, reused by their next message', async () => {
    const id = bsuid(1);
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id, username: 'pablomorales' }));
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id, username: 'pablomorales' }));
    const rows = await contactsOf(accountA, 'wa_user_id', id);
    expect(rows).toEqual([expect.objectContaining({ phone: '', wa_user_id: id, wa_username: 'pablomorales' })]);
    expect(await messagesOf(rows[0].id)).toBe(2);
  });

  it('the contacts table shows the username in place of the number, masked for a masked member', async () => {
    const id = bsuid(7);
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id, username: 'shown_handle' }));
    const [created] = await contactsOf(accountA, 'wa_user_id', id);
    const find = async (ctx: TenantContext) =>
      (await scopeContacts(ctx, {}, { offset: 0, limit: 100 })).contacts.find((c) => c.id === created.id);
    expect(await find({ accountId: accountA, userId: adminA, role: 'owner' })).toMatchObject({ wa_username: 'shown_handle', wa_user_id: id });
    const masked = await find({ accountId: accountA, userId: maskedA, role: 'agent' });
    // Masked like a number: the last characters only. (The display name, filled from the
    // username when Meta sends no profile name, is a name and is not masked.)
    expect(masked?.wa_username).toMatch(/^•+dle$/);
    expect(masked?.wa_user_id).not.toBe(id);
    expect(JSON.stringify(masked)).not.toContain(id);
  });

  it('the same BSUID on another workspace is a separate contact; neither workspace sees the other', async () => {
    const id = bsuid(2);
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id }));
    await processWebhook(inbound(numberB, { from_user_id: id, user_id: id }));
    const [a] = await contactsOf(accountA, 'wa_user_id', id);
    const [b] = await contactsOf(accountB, 'wa_user_id', id);
    expect(a.id).not.toBe(b.id);
    expect(await messagesOf(a.id)).toBe(1);
    expect(await messagesOf(b.id)).toBe(1);
    // Under RLS, workspace B's scope cannot find A's contact by the shared BSUID.
    const seen = await withTenant({ accountId: accountB, userId: adminB, role: 'admin' },
      (tx) => tx.contacts.findMany({ where: { wa_user_id: id }, select: { id: true } }));
    expect(seen).toEqual([{ id: b.id }]);
  });

  it('links the BSUID onto a known phone contact when both arrive, then matches BSUID-only messages to it', async () => {
    const phone = `1999${seed}`, id = bsuid(3);
    await processWebhook(inbound(numberA, { from: phone, wa_id: phone }));
    const [known] = await contactsOf(accountA, 'phone', phone);
    expect(known.wa_user_id).toBeNull();
    await processWebhook(inbound(numberA, { from: phone, wa_id: phone, from_user_id: id, user_id: id, username: 'linked_user' }));
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id }));
    expect(await contactsOf(accountA, 'wa_user_id', id)).toEqual([{ id: known.id, phone, wa_user_id: id, wa_username: 'linked_user' }]);
    expect(await messagesOf(known.id)).toBe(3);
  });

  it('fills the phone on a BSUID-only contact once Meta shares the number', async () => {
    const phone = `1998${seed}`, id = bsuid(4);
    await processWebhook(inbound(numberA, { from_user_id: id, user_id: id }));
    await processWebhook(inbound(numberA, { from: phone, wa_id: phone, from_user_id: id, user_id: id }));
    expect(await contactsOf(accountA, 'wa_user_id', id)).toEqual([expect.objectContaining({ phone, wa_user_id: id })]);
  });

  it('moves the contact to the new BSUID when Meta rotates it (user_changed_user_id), without a chat message', async () => {
    const before = bsuid(5), after = bsuid(6);
    await processWebhook(inbound(numberA, { from_user_id: before, user_id: before }));
    const [contact] = await contactsOf(accountA, 'wa_user_id', before);
    // Meta's system webhook: no from, no from_user_id, no contacts[].
    const change = inbound(numberA, {}, { type: 'system', text: undefined,
      system: { type: 'user_changed_user_id', body: 'User changed', user_id: after, previous_user_id: before } }) as unknown as
      { entry: { changes: { value: { contacts?: unknown } }[] }[] };
    delete change.entry[0].changes[0].value.contacts;
    await processWebhook(change as never);
    expect(await contactsOf(accountA, 'wa_user_id', before)).toEqual([]);
    expect((await contactsOf(accountA, 'wa_user_id', after))[0].id).toBe(contact.id);
    expect(await messagesOf(contact.id)).toBe(1);
    // Their next message lands on the same contact.
    await processWebhook(inbound(numberA, { from_user_id: after, user_id: after }));
    expect(await messagesOf(contact.id)).toBe(2);
  });

  it('records a message with neither a phone nor a BSUID as unroutable, creating nothing', async () => {
    const contactsBefore = (await owner.query('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [accountA])).rows[0].n;
    await expect(processWebhook(inbound(numberA, {}))).resolves.toBeUndefined();
    await processWebhook(inbound(numberA, { from_user_id: 'not a bsuid' }));
    expect((await owner.query('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [accountA])).rows[0].n).toBe(contactsBefore);
    const recorded = (await owner.query('SELECT field, phone_number_id, event, reason, hits FROM whatsapp_unroutable_webhooks WHERE phone_number_id=$1', [numberA])).rows;
    expect(recorded).toEqual([{ field: 'messages', phone_number_id: numberA, event: 'MESSAGE_NO_SENDER', reason: 'unhandled', hits: 2 }]);
  });
});
