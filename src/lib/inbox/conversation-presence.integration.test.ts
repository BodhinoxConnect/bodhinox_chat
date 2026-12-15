// v1.1-f on PostgreSQL: who else has a chat open or is typing in it. Members see each other by name
// only, stale beats drop out by the database clock, hidden and unknown chats answer 404 and write
// nothing, rows are tenant-scoped and own-write under forced RLS, the worker sweeps old rows, the
// table stays out of the realtime outbox and a contact merge leaves no row on the folded chat.
// Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { mergeContacts } from '@/lib/contacts/merge';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { encrypt } from '@/lib/whatsapp/encryption';
import { LabelError } from './labels';
import { beatConversationPresence } from './conversation-presence';
import type { PresenceState } from './conversation-presence-shared';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [adminA, agentA, agent2A, viewerA, ownerB];
const asAdmin: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asAgent2: TenantContext = { accountId: accountA, userId: agent2A, role: 'agent' };
const asViewer: TenantContext = { accountId: accountA, userId: viewerA, role: 'viewer' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const NAMES: Record<string, string> = { [adminA]: 'Anita Admin', [agentA]: 'Arjun Agent', [agent2A]: 'Bela Agent', [viewerA]: 'Vik Viewer' };
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phone = 0;

const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error instanceof LabelError ? error.code : 'other'));
const beat = (ctx: TenantContext, conversationId: string | null, state: PresenceState = 'viewing') =>
  beatConversationPresence(ctx, { conversationId, state });
const rows = async (where = 'TRUE', params: unknown[] = []) =>
  (await q(`SELECT count(*)::int AS n FROM conversation_presence WHERE account_id=$1 AND ${where}`, [accountA, ...params]))[0].n as number;
const clear = () => q('DELETE FROM conversation_presence WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);

async function chat(account: string, by: string, assignee: string | null = null): Promise<string> {
  const contact = (await q('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
    [account, by, `9197${seed}${String(phone++).padStart(2, '0')}`]))[0].id;
  return (await q('INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,last_message_at) VALUES($1,$2,$3,$4,now()) RETURNING id',
    [account, by, contact, assignee]))[0].id;
}

const setVisibility = (value: 'all' | 'assigned_or_team') => q(
  `INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
   ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [accountA, value]);

describe.skipIf(!ownerUrl || !appUrl)('conversation presence on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Presence test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Presence A',$2),($3,'Presence B',$4)", [accountA, adminA, accountB, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`,
      [accountA, adminA, agentA, agent2A, viewerA, accountB, ownerB]);
    for (const [user, name] of Object.entries(NAMES)) {
      await q(`INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1::uuid,$2,$4,$3,'agent')
        ON CONFLICT (user_id) DO UPDATE SET full_name=EXCLUDED.full_name, account_id=EXCLUDED.account_id`, [user, name, accountA, `${user}@example.invalid`]);
    }
  });

  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('shows two members to each other by name only, never the caller', async () => {
    await setVisibility('all');
    const id = await chat(accountA, adminA);
    expect((await beat(asAgent, id)).others).toEqual([]);
    const admin = await beat(asAdmin, id);
    expect(admin.others).toEqual([{ name: NAMES[agentA], typing: false }]);
    const agent = await beat(asAgent, id);
    expect(agent.others).toEqual([{ name: NAMES[adminA], typing: false }]);
    const text = JSON.stringify([admin, agent]);
    for (const user of users) expect(text).not.toContain(user);
    expect(text).not.toContain('@example.invalid');
    expect(await rows('conversation_id=$2', [id])).toBe(2);
    await clear();
  });

  it('marks typing, clears it on stopped, and a later viewing beat keeps a fresh typing mark', async () => {
    const id = await chat(accountA, adminA);
    await beat(asAgent, id, 'typing');
    expect((await beat(asAdmin, id)).others).toEqual([{ name: NAMES[agentA], typing: true }]);
    await beat(asAgent, id, 'viewing');
    expect((await beat(asAdmin, id)).others).toEqual([{ name: NAMES[agentA], typing: true }]);
    await beat(asAgent, id, 'stopped');
    expect((await beat(asAdmin, id)).others).toEqual([{ name: NAMES[agentA], typing: false }]);
    // Typing members come first.
    await beat(asAgent2, id, 'typing');
    expect((await beat(asAdmin, id)).others).toEqual([{ name: NAMES[agent2A], typing: true }, { name: NAMES[agentA], typing: false }]);
    await clear();
  });

  it('drops stale beats and stale typing marks by the database clock', async () => {
    const id = await chat(accountA, adminA);
    await beat(asAgent, id, 'typing');
    // Still typing 9 s later (outlives one 8 s beat), no longer after 13 s.
    await q("UPDATE conversation_presence SET typing_at = now() - interval '9 seconds' WHERE user_id=$1", [agentA]);
    expect((await beat(asAdmin, id)).others).toEqual([{ name: NAMES[agentA], typing: true }]);
    await q("UPDATE conversation_presence SET typing_at = now() - interval '13 seconds' WHERE user_id=$1", [agentA]);
    const fresh = await beat(asAdmin, id);
    expect(fresh.others).toEqual([{ name: NAMES[agentA], typing: false }]);
    expect(fresh.busy).toContain(id);
    await q("UPDATE conversation_presence SET last_seen_at = now() - interval '21 seconds' WHERE user_id=$1", [agentA]);
    const stale = await beat(asAdmin, id);
    expect(stale.others).toEqual([]);
    expect(stale.busy).not.toContain(id);
    await clear();
  });

  it('answers hidden, unknown, malformed and other-workspace chats alike with 404 and writes nothing', async () => {
    await setVisibility('assigned_or_team');
    const hidden = await chat(accountA, adminA, agent2A);
    const other = await chat(accountB, ownerB);
    for (const id of [hidden, randomUUID(), 'not-a-uuid', other]) {
      for (const state of ['viewing', 'typing', 'left'] as const) {
        expect(await code(beat(asAgent, id, state))).toBe('not_found');
      }
    }
    expect(await rows('user_id=$2', [agentA])).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM conversation_presence WHERE account_id=$1', [accountB]))[0].n).toBe(0);
    await setVisibility('all');
  });

  it('lists busy chats another member is on that the caller may see; a null beat writes nothing', async () => {
    await setVisibility('assigned_or_team');
    const hidden = await chat(accountA, adminA, agent2A);
    const shared = await chat(accountA, adminA, agentA);
    const mine = await chat(accountA, adminA, agentA);
    await beat(asAdmin, hidden);
    await beat(asAdmin, shared);
    await beat(asAgent, mine);
    const busy = (await beat(asAgent, null)).busy;
    expect(busy).toContain(shared);
    expect(busy).not.toContain(hidden);
    expect(busy).not.toContain(mine);
    expect(await rows('user_id=$2', [agentA])).toBe(1);
    // Owners and admins are never limited by agent visibility: the agent's chat shows (their own rows do not).
    expect((await beat(asAdmin, null)).busy).toEqual(expect.arrayContaining([mine]));
    // A viewer is limited like an agent: none of these chats is assigned to them, so none shows.
    // The null beat ignores the state and writes nothing.
    const viewerBusy = (await beat(asViewer, null, 'typing')).busy;
    for (const id of [hidden, shared, mine]) expect(viewerBusy).not.toContain(id);
    expect(await rows('user_id=$2', [viewerA])).toBe(0);
    await setVisibility('all');
    await clear();
  });

  it("deletes only the caller's row on left", async () => {
    const id = await chat(accountA, adminA);
    await beat(asAdmin, id);
    await beat(asAgent, id);
    const left = await beat(asAgent, id, 'left');
    expect(left.others).toEqual([]);
    expect(await rows('conversation_id=$2 AND user_id=$3', [id, agentA])).toBe(0);
    expect(await rows('conversation_id=$2 AND user_id=$3', [id, adminA])).toBe(1);
    await clear();
  });

  it('keeps rows inside the workspace and lets members write only their own row', async () => {
    const id = await chat(accountA, adminA);
    await beat(asAdmin, id);
    expect(await withTenant(asB, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM conversation_presence`)).toEqual([{ n: 0 }]);
    expect(await withTenant(asAgent, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM conversation_presence`)).toEqual([{ n: 1 }]);
    const forged = withTenant(asAgent, (tx) => tx.$executeRaw`INSERT INTO conversation_presence(account_id,conversation_id,user_id)
      VALUES(${accountA}::uuid, ${id}::uuid, ${agent2A}::uuid)`);
    await expect(forged).rejects.toThrow(/row-level security/i);
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE conversation_presence SET last_seen_at = now() WHERE user_id=${adminA}::uuid`)).toBe(0);
    expect(await withTenant(asAgent, (tx) => tx.$executeRaw`DELETE FROM conversation_presence WHERE user_id=${adminA}::uuid`)).toBe(0);
    expect(await rows('user_id=$2', [adminA])).toBe(1);
    await clear();
  });

  it('drops a removed member from others and from the busy list', async () => {
    const id = await chat(accountA, adminA);
    await beat(asAgent2, id);
    const before = await beat(asAdmin, id);
    expect(before.others).toEqual([{ name: NAMES[agent2A], typing: false }]);
    expect(before.busy).toContain(id);
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [accountA, agent2A]);
    const after = await beat(asAdmin, id);
    expect(after.others).toEqual([]);
    expect(after.busy).not.toContain(id);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [accountA, agent2A]);
    await clear();
  });

  it.skipIf(!workerUrl)('the hourly retention sweep removes only rows older than 10 minutes', async () => {
    const old = await chat(accountA, adminA), fresh = await chat(accountA, adminA);
    await beat(asAdmin, old);
    await beat(asAgent, old);
    await beat(asAdmin, fresh);
    await q("UPDATE conversation_presence SET last_seen_at = now() - interval '11 minutes' WHERE conversation_id=$1", [old]);
    await runDataRetentionSweep();
    expect(await rows('conversation_id=$2', [old])).toBe(0);
    expect(await rows('conversation_id=$2', [fresh])).toBe(1);
    await clear();
  });

  it('stays out of the realtime outbox', async () => {
    const triggers = await q("SELECT tgname FROM pg_trigger WHERE tgrelid = 'conversation_presence'::regclass AND NOT tgisinternal");
    expect(triggers.map((t) => t.tgname)).toEqual(['conversation_presence_merge_guard']);
    const id = await chat(accountA, adminA);
    const count = async () => (await q('SELECT count(*)::int AS n FROM outbox_events WHERE account_id=$1', [accountA]))[0].n as number;
    const before = await count();
    await beat(asAdmin, id);
    await beat(asAdmin, id, 'typing');
    await beat(asAdmin, id, 'left');
    expect(await count()).toBe(before);
  });

  it('leaves no row on a folded conversation after a contact merge, and goes with a deleted conversation', async () => {
    const config = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
      VALUES($1,$2,$3,$4,$5,'connected') RETURNING id`, [accountA, adminA, `76${seed}`, `86${seed}`, encrypt('test-only-token')]))[0].id;
    const contact = async (number: string) => (await q('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
      [accountA, adminA, number]))[0].id as string;
    const keep = await contact(`+44 7700 8${seed.slice(-5)}`), merged = await contact(`+44 07700 8${seed.slice(-5)}`);
    const conversation = async (contactId: string) => (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id)
      VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`, [accountA, adminA, contactId, config]))[0].id as string;
    const keepChat = await conversation(keep), mergedChat = await conversation(merged);
    await beat(asAdmin, keepChat);
    await beat(asAdmin, mergedChat);
    await beat(asAgent, mergedChat);
    await mergeContacts({ accountId: accountA, userId: adminA, role: 'admin' }, keep, merged);
    expect(await rows('conversation_id=$2', [mergedChat])).toBe(0);
    expect(await rows('conversation_id=$2 AND user_id=$3', [keepChat, adminA])).toBe(1);

    const gone = await chat(accountA, adminA);
    await beat(asAdmin, gone);
    await q('DELETE FROM conversations WHERE id=$1', [gone]);
    expect(await rows('conversation_id=$2', [gone])).toBe(0);
    await clear();
  });
});
