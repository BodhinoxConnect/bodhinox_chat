// Inbox P1.2 (owner decision D1) on PostgreSQL: pinned chats are per member, at most 10,
// only on conversations the member may see, and go with their conversation (delete and
// contact merge). Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { mergeContacts } from '@/lib/contacts/merge';
import { encrypt } from '@/lib/whatsapp/encryption';
import { LabelError } from './labels';
import { listPins, PIN_LIMIT, setPin } from './pins';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [adminA, agentA, agent2A, viewerA, ownerB];
const asAdmin: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asAgent2: TenantContext = { accountId: accountA, userId: agent2A, role: 'agent' };
const asViewer: TenantContext = { accountId: accountA, userId: viewerA, role: 'viewer' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phone = 0;

const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error instanceof LabelError ? error.code : 'other'));
const pinned = async (ctx: TenantContext) => (await listPins(ctx)).map((pin) => pin.conversation_id);

/** A contact and its conversation, assigned to `assignee`. */
async function chat(account: string, by: string, assignee: string | null = null): Promise<string> {
  const contact = (await q('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
    [account, by, `9198${seed}${String(phone++).padStart(2, '0')}`]))[0].id;
  return (await q('INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,last_message_at) VALUES($1,$2,$3,$4,now()) RETURNING id',
    [account, by, contact, assignee]))[0].id;
}

const setVisibility = (value: 'all' | 'assigned_or_team') => q(
  `INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
   ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [accountA, value]);

describe.skipIf(!ownerUrl || !appUrl)('pinned chats on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Pins test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Pins A',$2),($3,'Pins B',$4)", [accountA, adminA, accountB, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`,
      [accountA, adminA, agentA, agent2A, viewerA, accountB, ownerB]);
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

  it('pins and unpins per member, newest first, idempotently, for every role including viewers', async () => {
    const first = await chat(accountA, adminA), second = await chat(accountA, adminA);
    await setPin(asViewer, first, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await setPin(asViewer, second, true);
    const before = await listPins(asViewer);
    expect(before.map((pin) => pin.conversation_id)).toEqual([second, first]);
    expect(Number.isNaN(Date.parse(before[0].pinned_at))).toBe(false);
    // A re-pin succeeds and keeps its first time and place.
    await setPin(asViewer, first, true);
    expect(await listPins(asViewer)).toEqual(before);
    // Another member sees none of them and cannot unpin them (own rows only).
    expect(await listPins(asAgent2)).toEqual([]);
    await setPin(asAgent2, first, false);
    expect(await pinned(asViewer)).toEqual([second, first]);
    await setPin(asViewer, first, false);
    await setPin(asViewer, first, false);
    expect(await pinned(asViewer)).toEqual([second]);
    await setPin(asViewer, second, false);
    expect(await listPins(asViewer)).toEqual([]);
    expect(await code(setPin(asViewer, 'not-a-uuid', true))).toBe('not_found');
  });

  it('keeps pins inside the workspace: another account cannot pin, unpin or read them', async () => {
    const mine = await chat(accountA, adminA), theirs = await chat(accountB, ownerB);
    await setPin(asAgent, mine, true);
    expect(await code(setPin(asB, mine, true))).toBe('not_found');
    expect(await code(setPin(asB, mine, false))).toBe('not_found');
    expect(await code(setPin(asAgent, theirs, true))).toBe('not_found');
    expect(await listPins(asB)).toEqual([]);
    expect(await pinned(asAgent)).toEqual([mine]);
    // The app role sees only its own member's rows even without the explicit filters.
    const raw = await getPrisma().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.account_id', ${accountA}, true), set_config('app.user_id', ${agent2A}, true),
        set_config('app.account_role', 'agent', true)`;
      return tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM conversation_pins`;
    });
    expect(raw[0].n).toBe(0);
    await setPin(asAgent, mine, false);
  });

  it('allows 10 pins per member, race-safe, and a re-pin at the limit', async () => {
    const chats: string[] = [];
    for (let i = 0; i < PIN_LIMIT + 2; i++) chats.push(await chat(accountA, adminA));
    for (const id of chats.slice(0, PIN_LIMIT - 1)) await setPin(asAgent2, id, true);
    // Two pins race for the last place: exactly one wins.
    const race = await Promise.all([code(setPin(asAgent2, chats[PIN_LIMIT - 1], true)), code(setPin(asAgent2, chats[PIN_LIMIT], true))]);
    expect(race.sort()).toEqual([null, 'pin_limit'].sort());
    expect(await listPins(asAgent2)).toHaveLength(PIN_LIMIT);
    expect(await code(setPin(asAgent2, chats[PIN_LIMIT + 1], true))).toBe('pin_limit');
    // Re-pinning one already pinned is not refused; another member has their own 10.
    const winner = (await pinned(asAgent2)).find((id) => id === chats[PIN_LIMIT - 1] || id === chats[PIN_LIMIT])!;
    expect(await code(setPin(asAgent2, winner, true))).toBeNull();
    expect(await code(setPin(asAgent, chats[PIN_LIMIT + 1], true))).toBeNull();
    await setPin(asAgent2, winner, false);
    expect(await code(setPin(asAgent2, chats[PIN_LIMIT + 1], true))).toBeNull();
    for (const id of chats) {
      await setPin(asAgent2, id, false);
      await setPin(asAgent, id, false);
    }
  });

  it('lists only conversations the member may still see; hidden pins do not count toward the limit', async () => {
    const theirs = await chat(accountA, adminA, agent2A), open = await chat(accountA, adminA);
    await setPin(asAgent, theirs, true);
    await setPin(asAgent, open, true);
    await setVisibility('assigned_or_team');
    try {
      expect(await pinned(asAgent)).toEqual([open]);
      expect(await code(setPin(asAgent, theirs, true))).toBe('not_found');
      expect(await code(setPin(asAgent, theirs, false))).toBe('not_found');
      // Nine more visible pins fit beside the hidden one.
      const more: string[] = [];
      for (let i = 0; i < PIN_LIMIT - 1; i++) more.push(await chat(accountA, adminA));
      for (const id of more) await setPin(asAgent, id, true);
      expect(await listPins(asAgent)).toHaveLength(PIN_LIMIT);
      for (const id of more) await setPin(asAgent, id, false);
    } finally {
      await setVisibility('all');
    }
    // Access back: the pin shows again.
    expect((await pinned(asAgent)).sort()).toEqual([theirs, open].sort());
    await setPin(asAgent, theirs, false);
    await setPin(asAgent, open, false);
  });

  it('goes with its conversation when the conversation is deleted', async () => {
    const id = await chat(accountA, adminA);
    await setPin(asAdmin, id, true);
    await setPin(asAgent, id, true);
    await q('DELETE FROM conversations WHERE id=$1', [id]);
    expect(await listPins(asAdmin)).toEqual([]);
    expect((await q('SELECT count(*)::int AS n FROM conversation_pins WHERE conversation_id=$1', [id]))[0].n).toBe(0);
  });

  it('follows a contact merge onto the kept conversation without a duplicate pin', async () => {
    const config = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
      VALUES($1,$2,$3,$4,$5,'connected') RETURNING id`, [accountA, adminA, `77${seed}`, `87${seed}`, encrypt('test-only-token')]))[0].id;
    const contact = async (number: string) => (await q('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
      [accountA, adminA, number]))[0].id as string;
    const keep = await contact(`+44 7700 9${seed.slice(-5)}`), merged = await contact(`+44 07700 9${seed.slice(-5)}`);
    const conversation = async (contactId: string) => (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id)
      VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`, [accountA, adminA, contactId, config]))[0].id as string;
    const keepChat = await conversation(keep), mergedChat = await conversation(merged);
    await setPin(asAdmin, keepChat, true);
    await setPin(asAdmin, mergedChat, true);
    await setPin(asAgent, mergedChat, true);
    await mergeContacts({ accountId: accountA, userId: adminA, role: 'admin' }, keep, merged);
    expect(await pinned(asAdmin)).toEqual([keepChat]);
    expect(await pinned(asAgent)).toEqual([keepChat]);
    await setPin(asAdmin, keepChat, false);
    await setPin(asAgent, keepChat, false);
  });
});
