import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';
import { disconnectDatabases } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { listChatLeads } from './chat-leads';

// The Leads tab's "From chats" list on the app role: one row per contact, never
// the click id, no other workspace, masking and conversation visibility.

const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

const accountA = randomUUID(), accountB = randomUUID(), admin = randomUUID(), agent = randomUUID(), userB = randomUUID();
const asAdmin: TenantContext = { accountId: accountA, userId: admin, role: 'owner' };
const asAgent: TenantContext = { accountId: accountA, userId: agent, role: 'agent' };
const asB: TenantContext = { accountId: accountB, userId: userB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const CLICK_ID = `clid-secret-${seed}`;
let owner: pg.Client;
let returning: string, fresh: string, returningChat: string, freshChat: string;

describe.skipIf(!db)('people from chat ads on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Chat leads', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agent, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Chats A',$2),($3,'Chats B',$4)", [accountA, admin, accountB, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,'owner',false),($1,$3,'agent',true),($4,$5,'owner',false)", [accountA, admin, agent, accountB, userB]);
    await owner.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [accountA]);
    const contact = async (name: string, phone: string, createdDaysAgo: number) => (await owner.query(
      'INSERT INTO contacts(account_id,user_id,name,phone,created_at) VALUES($1,$2,$3,$4, now() - make_interval(days => $5)) RETURNING id',
      [accountA, admin, name, phone, createdDaysAgo])).rows[0].id as string;
    const chat = async (contactId: string, assigned: string | null) => (await owner.query(
      "INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id) VALUES($1,$2,$3,'open',$4) RETURNING id",
      [accountA, admin, contactId, assigned])).rows[0].id as string;
    returning = await contact('Returning', `+9186${seed}`, 30);
    fresh = await contact('Fresh', `+9187${seed}`, 1);
    const fromPost = await contact('Post only', `+9188${seed}`, 1);
    returningChat = await chat(returning, admin);
    freshChat = await chat(fresh, null);
    const click = (contactId: string, chatId: string | null, n: number, source: string, type: string, daysAgo: number) => owner.query(
      `INSERT INTO ad_referrals(account_id,contact_id,conversation_id,wa_message_id,source_id,source_type,headline,ctwa_clid,created_at)
       VALUES($1,$2,$3,$4,$5,$6,'Seen headline',$7, now() - make_interval(days => $8))`,
      [accountA, contactId, chatId, `wamid.chatlead.${seed}.${n}`, source, type, CLICK_ID, daysAgo]);
    await click(returning, returningChat, 1, '120000000021', 'ad', 10);
    await click(returning, returningChat, 2, '120000000022', 'ad', 0);
    await click(fresh, freshChat, 3, '120000000021', 'ad', 1);
    await click(fromPost, null, 4, '120000000023', 'post', 0);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('gives one row per person, latest click first, without the click id', async () => {
    const { people, nextCursor } = await listChatLeads(asAdmin, {});
    expect(people).toMatchObject([
      { contactId: returning, adId: '120000000022', adName: 'Seen headline', clicks: 2, isNew: false, conversationId: returningChat },
      { contactId: fresh, adId: '120000000021', clicks: 1, isNew: true, conversationId: freshChat, phone: `+9187${seed}` },
    ]);
    expect(nextCursor).toBeNull();
    expect(JSON.stringify(people)).not.toContain(CLICK_ID);
  });

  it('narrows by ad and keeps "new" judged on the first ad click ever', async () => {
    const { people } = await listChatLeads(asAdmin, { adId: '120000000022' });
    expect(people).toMatchObject([{ contactId: returning, clicks: 1, isNew: false }]);
  });

  it('starts after the cursor', async () => {
    const key = (await owner.query(`SELECT to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key FROM ad_referrals WHERE contact_id=$1`, [returning])).rows[0].key;
    const cursor = Buffer.from(`${key}|${returning}`).toString('base64url');
    expect((await listChatLeads(asAdmin, { cursor })).people.map((p) => p.contactId)).toEqual([fresh]);
  });

  it('masks numbers and hides another agent\'s chat from a limited agent', async () => {
    const { people } = await listChatLeads(asAgent, {});
    expect(people.map((p) => p.conversationId)).toEqual([null, freshChat]);
    expect(people[1].phone).not.toBe(`+9187${seed}`);
  });

  it('shows nothing of another workspace', async () => {
    expect((await listChatLeads(asB, {})).people).toEqual([]);
  });
});
