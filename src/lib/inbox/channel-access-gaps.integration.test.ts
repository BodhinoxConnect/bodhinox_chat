// Per-channel team access, the paths PR #105 left open, on PostgreSQL: an agent limited
// to WhatsApp number one gets no appointment or payment alert about a chat on number two,
// cannot read chat media by storage key that only a hidden chat carries (the same answer as
// an unknown key), and an API key minted by a member who is now limited stops working;
// routing that picked a member whose access was removed in the meantime picks the next
// member, or leaves the chat unassigned, instead of failing the inbound message. Unlimited
// agents and admins keep everything. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { generateApiKey } from '@/lib/api-keys/keys';
import { creatorIsChannelLimited } from '@/lib/api-keys/store';
import { requireApiKey } from '@/lib/auth/api-context';
import { staffNotificationRecipients } from '@/lib/appointments/events';
import { notifyPaid, type LinkRow } from '@/lib/payments/links';
import { readableMediaObject } from '@/lib/storage/server';
import { mediaObjectUrl } from '@/lib/storage/client';
import { setMemberChannels } from './channel-access';
import { applyInboundLifecycle } from './lifecycle';
import { createRoutingRule, deleteRoutingRule } from './routing';

// Routing race: the first access read of a pick may return a stale set (as if an admin removed
// the member's access right after it); every other read is the real one.
const race = vi.hoisted(() => ({ stale: null as Set<string> | null }));
vi.mock('./channel-access', async (importOriginal) => {
  const real = await importOriginal<typeof import('./channel-access')>();
  return {
    ...real,
    membersWithChannelAccess: async (...args: Parameters<typeof real.membersWithChannelAccess>) => {
      if (race.stale) {
        const stale = race.stale;
        race.stale = null;
        return stale;
      }
      return real.membersWithChannelAccess(...args);
    },
  };
});

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const account = randomUUID();
const adminA = randomUUID(), limitedA = randomUUID(), freeA = randomUUID();
const users = [adminA, limitedA, freeA];
const wa1 = randomUUID(), wa2 = randomUUID();
const asAdmin: TenantContext & { userId: string } = { accountId: account, userId: adminA, role: 'admin' };
const asLimited: TenantContext = { accountId: account, userId: limitedA, role: 'agent' };
const asFree: TenantContext = { accountId: account, userId: freeA, role: 'agent' };
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phone = 0;
const c = { wa1: '', wa2: '' };

async function newContact(): Promise<string> {
  return (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, adminA, `9197${seed}${String(phone++).padStart(2, '0')}`, `Gap ${phone}`])).rows[0].id as string;
}

async function conversation(wa: string, mediaUrl: string | null = null) {
  const contact = await newContact();
  const id = (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,last_message_at)
    VALUES($1,$2,$3,'whatsapp',$4,now()) RETURNING id`, [account, adminA, contact, wa])).rows[0].id as string;
  const message = (await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url)
    VALUES($1,$2,'customer',$3,'hello',$4) RETURNING id`, [account, id, mediaUrl ? 'image' : 'text', mediaUrl])).rows[0].id as string;
  return { id, contact, message };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('per-channel team access gaps on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Gap test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Channel gaps',$2)", [account, adminA]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent')",
      [account, adminA, limitedA, freeA]);
    await owner.query(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name,is_default) VALUES
      ($1,$3,$4,$5,'enc','connected','Brand one',true),($2,$3,$4,$6,'enc','connected','Brand two',false)`,
      [wa1, wa2, account, adminA, `pg-${seed}-1`, `pg-${seed}-2`]);
    c.wa1 = (await conversation(wa1)).id;
    c.wa2 = (await conversation(wa2)).id;
    await setMemberChannels(asAdmin, limitedA, { mode: 'selected', whatsapp: [wa1], instagram: [] });
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('sends an appointment staff alert from a hidden chat to the owners and admins, not the limited practitioner', async () => {
    const staff = async (user: string) => (await owner.query(
      'INSERT INTO appointment_staff(account_id,display_name,user_id) VALUES($1,$2,$3) RETURNING id', [account, `Staff ${user.slice(0, 4)}`, user])).rows[0].id as string;
    const limitedStaff = await staff(limitedA), freeStaff = await staff(freeA);
    const recipients = (staffId: string, conversationId: string | null) => withTenant({ accountId: account, role: 'owner' },
      (tx) => staffNotificationRecipients(tx, account, { staff_id: staffId, conversation_id: conversationId }), getWorkerPrisma());
    expect(await recipients(limitedStaff, c.wa2)).toEqual([adminA]);
    // Positive controls: their own channel, no chat at all, and an unlimited practitioner.
    expect(await recipients(limitedStaff, c.wa1)).toEqual([limitedA]);
    expect(await recipients(limitedStaff, null)).toEqual([limitedA]);
    expect(await recipients(freeStaff, c.wa2)).toEqual([freeA]);
  });

  it('sends a paid-link alert from a hidden chat to the owners and admins, not the limited creator', async () => {
    const paid = async (createdBy: string, conversationId: string) => {
      const id = randomUUID();
      await withTenant({ accountId: account, role: 'owner' }, (tx) => notifyPaid(tx, {
        id, account_id: account, amount_minor: 1000, currency: 'INR', created_by: createdBy, conversation_id: conversationId, contact_id: null,
      } as LinkRow), getWorkerPrisma());
      return (await owner.query('SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND dedupe_key=$2 ORDER BY user_id',
        [account, `payment:${id}:paid`])).rows.map((row) => row.user_id);
    };
    expect(await paid(limitedA, c.wa2)).toEqual([adminA]);
    expect(await paid(limitedA, c.wa1)).toEqual([limitedA]);
    expect(await paid(freeA, c.wa2)).toEqual([freeA]);
  });

  it('serves chat media by storage key only with a conversation the caller can see', async () => {
    const root = `account-${account}`;
    const keys = { hidden: `${root}/inbound/${seed}-hidden.jpg`, own: `${root}/inbound/${seed}-own.jpg`,
      library: `${root}/library/${seed}-lib.jpg`, upload: `${root}/uploads/${seed}-draft.jpg` };
    for (const [name, key] of Object.entries(keys))
      await owner.query(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library)
        VALUES($1,'chat-media',$2,'image/jpeg',10,$3)`, [account, key, name === 'library']);
    await conversation(wa2, mediaObjectUrl('chat-media', keys.hidden));
    await conversation(wa1, mediaObjectUrl('chat-media', keys.own));
    await conversation(wa2, mediaObjectUrl('chat-media', keys.library));
    const read = async (ctx: TenantContext, key: string) =>
      (await withTenant(ctx, (tx) => readableMediaObject(tx, ctx, 'chat-media', key))).length;
    // A hidden chat's media reads exactly like an unknown key.
    expect(await read(asLimited, keys.hidden)).toBe(0);
    expect(await read(asLimited, `${root}/inbound/${seed}-unknown.jpg`)).toBe(0);
    expect(await read(asLimited, keys.own)).toBe(1);
    expect(await read(asLimited, keys.library)).toBe(1);
    expect(await read(asLimited, keys.upload)).toBe(1);
    // Left from a message the customer deleted (message-revoke.ts): not a member's own upload, so only a chat that still has it opens it.
    await owner.query('UPDATE media_objects SET conversation_id=(SELECT id FROM conversations WHERE account_id=$1 LIMIT 1) WHERE account_id=$1 AND object_key=ANY($2::text[])',
      [account, [keys.own, keys.upload]]);
    expect(await read(asLimited, keys.own)).toBe(1);
    for (const mark of ['conversation_id', 'deleted_at']) {
      if (mark === 'deleted_at') await owner.query('UPDATE media_objects SET conversation_id=NULL, deleted_at=now() WHERE account_id=$1 AND object_key=$2', [account, keys.upload]);
      for (const ctx of [asLimited, asFree]) expect(await read(ctx, keys.upload), mark).toBe(0);
      expect(await read(asAdmin, keys.upload), mark).toBe(1);
    }
    await owner.query('UPDATE media_objects SET conversation_id=NULL, deleted_at=NULL WHERE account_id=$1', [account]);
    // Unlimited agents and admins read everything, as before.
    for (const ctx of [asFree, asAdmin]) for (const key of Object.values(keys)) expect(await read(ctx, key)).toBe(1);
  });

  it('refuses an API key whose creator is now limited to some channels; other keys keep working', async () => {
    expect(await creatorIsChannelLimited(account, limitedA)).toBe(true);
    expect(await creatorIsChannelLimited(account, freeA)).toBe(false);
    expect(await creatorIsChannelLimited(account, adminA)).toBe(false);
    expect(await creatorIsChannelLimited(account, null)).toBe(false);
    const mint = async (createdBy: string) => {
      const key = generateApiKey();
      await owner.query(`INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'Gap key',$3,$4,'{}')`,
        [account, createdBy, key.prefix, key.hash]);
      return new Request('https://crm.example.test/api/v1/me', { headers: { authorization: `Bearer ${key.plaintext}` } });
    };
    await expect(requireApiKey(await mint(limitedA))).rejects.toMatchObject({ status: 401 });
    expect((await requireApiKey(await mint(freeA))).accountId).toBe(account);
    expect((await requireApiKey(await mint(adminA))).accountId).toBe(account);
  });

  it('routes past a member whose access was removed during the pick, or leaves the chat unassigned', async () => {
    const assignee = async (id: string) =>
      (await owner.query('SELECT assigned_agent_id::text AS a FROM conversations WHERE id=$1', [id])).rows[0].a as string | null;
    const roundRobin = await createRoutingRule(asAdmin, { name: 'Race', enabled: true, reassign_after_minutes: null, conditions: {},
      assign_to: { mode: 'round_robin', user_ids: [limitedA, freeA] } });
    try {
      const routed = await conversation(wa2);
      race.stale = new Set([limitedA]);
      const result = await applyInboundLifecycle({ accountId: account, conversationId: routed.id, contactId: routed.contact,
        messageId: routed.message, text: 'hi' });
      expect(race.stale).toBeNull();
      expect(result.routedTo).toBe(freeA);
      expect(await assignee(routed.id)).toBe(freeA);
      // The refused pick's round-robin step was undone with it.
      expect((await owner.query('SELECT round_robin_last_user_id::text AS l FROM routing_rules WHERE id=$1', [roundRobin.id])).rows[0].l).toBe(freeA);
    } finally {
      await deleteRoutingRule(asAdmin, roundRobin.id);
    }
    const only = await createRoutingRule(asAdmin, { name: 'Race only', enabled: true, reassign_after_minutes: null, conditions: {},
      assign_to: { mode: 'member', user_id: limitedA } });
    try {
      const routed = await conversation(wa2);
      race.stale = new Set([limitedA]);
      const result = await applyInboundLifecycle({ accountId: account, conversationId: routed.id, contactId: routed.contact,
        messageId: routed.message, text: 'hi' });
      expect(result).toMatchObject({ state: 'requesting', routedTo: null });
      expect(await assignee(routed.id)).toBeNull();
      // Positive control: no race, their own channel.
      const own = await conversation(wa1);
      expect((await applyInboundLifecycle({ accountId: account, conversationId: own.id, contactId: own.contact,
        messageId: own.message, text: 'hi' })).routedTo).toBe(limitedA);
    } finally {
      await deleteRoutingRule(asAdmin, only.id);
    }
  });
});
