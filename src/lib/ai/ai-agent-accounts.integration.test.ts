import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { createAgent, deleteAgent, pickAgentTx, updateAgent } from './agents';
import { getAiChannels, setAccountAgent, setAgentAccount, setAiActive } from './agent-accounts';
import { accountState } from './agent-accounts-view';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const admin = randomUUID(), member = randomUUID(), ownerBUser = randomUUID();
const adminA: TenantContext = { accountId: accountA, userId: admin, role: 'admin' };
const memberA: TenantContext = { accountId: accountA, userId: member, role: 'agent' };
const ownerB: TenantContext = { accountId: accountB, userId: ownerBUser, role: 'owner' };
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
const ids = { waA1: '', waA2: '', waA3: '', igA1: '', igA2: '', waB: '', igB: '' };
const conv = { wa1: '', wa2: '', legacy: '', ig1: '', wa3: '' };

const worker = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const pick = (conversationId: string, channel: 'whatsapp' | 'instagram' = 'whatsapp') =>
  worker(accountA, (tx) => pickAgentTx(tx, accountA, channel, conversationId));
const columns = async (accountId = accountA) => (await owner.query(
  'SELECT is_active, auto_reply_enabled, instagram_auto_reply_enabled FROM ai_configs WHERE account_id=$1', [accountId])).rows[0];
const bindingCount = async (accountId = accountA) => (await owner.query(
  'SELECT count(*)::int AS n FROM ai_agent_account_bindings WHERE account_id=$1', [accountId])).rows[0].n as number;

async function addNumber(accountId: string, userId: string, n: string, isDefault = false): Promise<string> {
  return (await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default,display_name)
    VALUES($1,$2,$3,'test-only-encrypted','connected',$4,$5) RETURNING id`, [accountId, userId, `77${seed}${n}`, isDefault, `Number ${n}`])).rows[0].id;
}
async function addInstagram(accountId: string, userId: string, n: string): Promise<string> {
  return (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
    VALUES($1,$2,$3,'test-only-encrypted',ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id`,
  [accountId, `78${seed}${n}`, `shop${n}`, userId])).rows[0].id;
}
async function addConversation(n: string, opts: { number?: string | null; instagram?: string }): Promise<string> {
  const contact = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, admin, `+9198${seed}${n}`, `Bindings ${n}`])).rows[0].id;
  if (opts.instagram) {
    return (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`,
      [accountA, admin, contact, opts.instagram])).rows[0].id;
  }
  const id = (await owner.query('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, admin, contact, opts.number ?? null])).rows[0].id;
  // An old conversation from before numbers were stamped on it.
  if (opts.number === null) await owner.query('UPDATE conversations SET whatsapp_config_id=NULL WHERE id=$1', [id]);
  return id;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Where the AI answers: per-account agent bindings on PostgreSQL', { timeout: 120_000 }, () => {
  const instagramFlag = process.env.INSTAGRAM_ENABLED;
  beforeAll(async () => {
    process.env.INSTAGRAM_ENABLED = 'true';
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Bindings test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[admin, member, ownerBUser]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Bindings A',$2),($3,'Bindings B',$4)", [accountA, admin, accountB, ownerBUser]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'owner')",
      [accountA, admin, member, accountB, ownerBUser]);
    // A answers on WhatsApp and not on Instagram (the Instagram switch defaults off); B answers on both.
    await owner.query(`INSERT INTO ai_configs(account_id,provider,model,api_key,is_active,auto_reply_enabled,instagram_auto_reply_enabled)
      VALUES($1,'openai','gpt-x','encrypted-placeholder',true,true,false),($2,'openai','gpt-x','encrypted-placeholder',true,true,true)`, [accountA, accountB]);
    ids.waA1 = await addNumber(accountA, admin, '1', true);
    ids.waA2 = await addNumber(accountA, admin, '2');
    ids.igA1 = await addInstagram(accountA, admin, '1');
    ids.igA2 = await addInstagram(accountA, admin, '2');
    ids.waB = await addNumber(accountB, ownerBUser, '9', true);
    ids.igB = await addInstagram(accountB, ownerBUser, '9');
    conv.wa1 = await addConversation('1', { number: ids.waA1 });
    conv.wa2 = await addConversation('2', { number: ids.waA2 });
    conv.legacy = await addConversation('3', { number: null });
    conv.ig1 = await addConversation('4', { instagram: ids.igA1 });
  });
  afterAll(async () => {
    if (instagramFlag === undefined) delete process.env.INSTAGRAM_ENABLED; else process.env.INSTAGRAM_ENABLED = instagramFlag;
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, member, ownerBUser]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('changes nothing on deploy: no rows, the same agent answers and each channel keeps its on/off', async () => {
    // Before any agent row: the legacy single agent, exactly as before the migration.
    for (const id of [conv.wa1, conv.wa2, conv.legacy]) expect(await pick(id)).toEqual({ kind: 'legacy' });
    const before = await columns();
    const view = await getAiChannels(adminA);
    expect(await bindingCount()).toBe(0);
    expect(await columns()).toEqual(before);
    const def = view.agents.find((a) => a.is_default)!;
    for (const id of [conv.wa1, conv.wa2, conv.legacy]) expect(await pick(id)).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    expect(await pick(conv.ig1, 'instagram')).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    // The view shows exactly today's per-channel behaviour: WhatsApp on, Instagram off (its switch is off).
    expect(view.channel_on).toEqual({ whatsapp: true, instagram: false });
    const state = (id: string) => accountState(view, view.accounts.find((a) => a.id === id)!).kind;
    expect([state(ids.waA1), state(ids.waA2)]).toEqual(['on', 'on']);
    expect([state(ids.igA1), state(ids.igA2)]).toEqual(['off', 'off']);
    // Only this workspace's numbers and accounts, and never a token.
    expect(view.accounts.map((a) => a.id).sort()).toEqual([ids.waA1, ids.waA2, ids.igA1, ids.igA2].sort());
    expect(JSON.stringify(view)).not.toContain('test-only-encrypted');
  });

  it('keeps workspace B out of A: it cannot read, write or bind A’s agent, number or Instagram account', async () => {
    const { agents: [defA] } = await getAiChannels(adminA);
    const { agents: [defB] } = await getAiChannels(ownerB);
    await setAgentAccount(adminA, defA.id, { channel: 'whatsapp', account_id: ids.waA2 }, false);
    expect(await withTenant(ownerB, (tx) => tx.$queryRaw`SELECT id FROM ai_agent_account_bindings`)).toEqual([]);
    expect((await getAiChannels(ownerB)).accounts.map((a) => a.id).sort()).toEqual([ids.waB, ids.igB].sort());
    // Application checks: another workspace's agent or account is simply not found.
    await expect(setAgentAccount(ownerB, defA.id, { channel: 'whatsapp', account_id: ids.waB }, false)).rejects.toMatchObject({ code: 'not_found' });
    await expect(setAgentAccount(ownerB, defB.id, { channel: 'whatsapp', account_id: ids.waA1 }, false)).rejects.toMatchObject({ code: 'not_found' });
    await expect(setAccountAgent(ownerB, { channel: 'instagram', account_id: ids.igA1 }, null)).rejects.toMatchObject({ code: 'not_found' });
    // Database checks even if a route forgot: RLS refuses another workspace's row, the composite keys refuse a cross-workspace binding.
    await expect(withTenant(ownerB, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled)
      VALUES (${accountA}::uuid, ${defA.id}::uuid, 'whatsapp', ${ids.waA1}::uuid, true)`)).rejects.toThrow();
    await expect(withTenant(ownerB, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled)
      VALUES (${accountB}::uuid, ${defB.id}::uuid, 'whatsapp', ${ids.waA1}::uuid, true)`)).rejects.toThrow();
    await expect(withTenant(ownerB, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, instagram_account_id, enabled)
      VALUES (${accountB}::uuid, ${defA.id}::uuid, 'instagram', ${ids.igB}::uuid, true)`)).rejects.toThrow();
    expect(await withTenant(ownerB, (tx) => tx.$executeRaw`UPDATE ai_agent_account_bindings SET enabled=true`)).toBe(0);
    expect(await withTenant(ownerB, (tx) => tx.$executeRaw`DELETE FROM ai_agent_account_bindings`)).toBe(0);
    expect(await bindingCount(accountB)).toBe(0);
    // The target check: a WhatsApp row must name a number and nothing else.
    await expect(owner.query(`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, instagram_account_id, enabled) VALUES($1,$2,'whatsapp',$3,true)`,
      [accountA, defA.id, ids.igA1])).rejects.toThrow();
    // Put the row back to the default for the next tests.
    await setAgentAccount(adminA, defA.id, { channel: 'whatsapp', account_id: ids.waA2 }, true);
  });

  it('lets a member read but never write, and the worker read but never write', async () => {
    const view = await getAiChannels(memberA);
    expect(view.can_edit).toBe(false);
    const def = view.agents.find((a) => a.is_default)!;
    await expect(setAgentAccount(memberA, def.id, { channel: 'whatsapp', account_id: ids.waA1 }, false)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setAccountAgent(memberA, { channel: 'whatsapp', account_id: ids.waA1 }, null)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setAiActive(memberA, false)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(withTenant(memberA, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled)
      VALUES (${accountA}::uuid, ${def.id}::uuid, 'whatsapp', ${ids.waA1}::uuid, false)`)).rejects.toThrow();
    expect(await withTenant(memberA, (tx) => tx.$executeRaw`UPDATE ai_agent_account_bindings SET enabled=false`)).toBe(0);
    await expect(worker(accountA, (tx) => tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled)
      VALUES (${accountA}::uuid, ${def.id}::uuid, 'whatsapp', ${ids.waA1}::uuid, false)`)).rejects.toThrow();
    expect((await columns()).auto_reply_enabled).toBe(true);
  });

  it('picks the agent bound to the conversation’s own number, and stays quiet where the AI is off', async () => {
    const def = (await getAiChannels(adminA)).agents.find((a) => a.is_default)!;
    const sales = await createAgent(adminA, { name: 'Sales', instructions: 'Sell', channels: ['whatsapp'] });
    await updateAgent(adminA, sales.id, { enabled: true });
    // Sales alone answers number 2; the default (first in the list) keeps number 1 and the old unnumbered thread.
    const view = await setAccountAgent(adminA, { channel: 'whatsapp', account_id: ids.waA2 }, sales.id);
    expect(await pick(conv.wa2)).toMatchObject({ kind: 'agent', agent: { id: sales.id } });
    expect(await pick(conv.wa1)).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    expect(await pick(conv.legacy)).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    expect(accountState(view, view.accounts.find((a) => a.id === ids.waA2)!)).toMatchObject({ kind: 'on', agent: { id: sales.id } });
    // AI off for number 1: its threads (also the unnumbered one, which sends from number 1) get nobody.
    await setAccountAgent(adminA, { channel: 'whatsapp', account_id: ids.waA1 }, null);
    expect(await pick(conv.wa1)).toEqual({ kind: 'none', accountOff: true });
    expect(await pick(conv.legacy)).toEqual({ kind: 'none', accountOff: true });
    expect((await columns()).auto_reply_enabled).toBe(true);
    // Off for the last number too: the WhatsApp switch goes off with it.
    await setAccountAgent(adminA, { channel: 'whatsapp', account_id: ids.waA2 }, null);
    expect((await columns()).auto_reply_enabled).toBe(false);
    const audit = (await owner.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='ai.agent_accounts_updated' ORDER BY created_at", [accountA])).rows;
    expect(audit.at(-1).metadata).toMatchObject({ channel: 'whatsapp', account_row_id: ids.waA2, on: false, channel_changed: true });
    expect(JSON.stringify(audit)).not.toContain(`77${seed}`);
    await deleteAgent(adminA, sales.id);
    expect((await owner.query('SELECT count(*)::int AS n FROM ai_agent_account_bindings WHERE agent_id=$1', [sales.id])).rows[0].n).toBe(0);
  });

  it('turning one account on while its channel is off starts only that account', async () => {
    const def = (await getAiChannels(adminA)).agents.find((a) => a.is_default)!;
    const view = await setAgentAccount(adminA, def.id, { channel: 'instagram', account_id: ids.igA1 }, true);
    expect(await columns()).toMatchObject({ instagram_auto_reply_enabled: true });
    const state = (id: string) => accountState(view, view.accounts.find((a) => a.id === id)!).kind;
    expect(state(ids.igA1)).toBe('on');
    expect(state(ids.igA2)).toBe('off');
    expect(await pick(conv.ig1, 'instagram')).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    // Same on WhatsApp: number 1 back on with the switch, number 2 stays off.
    await setAgentAccount(adminA, def.id, { channel: 'whatsapp', account_id: ids.waA1 }, true);
    expect((await columns()).auto_reply_enabled).toBe(true);
    expect(await pick(conv.wa1)).toMatchObject({ kind: 'agent', agent: { id: def.id } });
    expect(await pick(conv.wa2)).toEqual({ kind: 'none', accountOff: true });
  });

  it('answers a newly connected number by default, and refuses to switch on a disconnected one', async () => {
    const def = (await getAiChannels(adminA)).agents.find((a) => a.is_default)!;
    ids.waA3 = await addNumber(accountA, admin, '3');
    conv.wa3 = await addConversation('5', { number: ids.waA3 });
    const view = await getAiChannels(adminA);
    expect(accountState(view, view.accounts.find((a) => a.id === ids.waA3)!)).toMatchObject({ kind: 'on', agent: { id: def.id } });
    expect(await pick(conv.wa3)).toMatchObject({ kind: 'agent', agent: { id: def.id } });

    await owner.query("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [ids.waA2]);
    await expect(setAgentAccount(adminA, def.id, { channel: 'whatsapp', account_id: ids.waA2 }, true)).rejects.toMatchObject({ code: 'account_disconnected' });
    // The stored choice is kept for when it is reconnected.
    expect((await owner.query('SELECT enabled FROM ai_agent_account_bindings WHERE whatsapp_config_id=$1 AND agent_id=$2', [ids.waA2, def.id])).rows).toEqual([{ enabled: false }]);
  });

  it('keeps the channel switch consistent with the rows under concurrent saves', async () => {
    await Promise.all([
      setAccountAgent(adminA, { channel: 'whatsapp', account_id: ids.waA1 }, null),
      setAccountAgent(adminA, { channel: 'whatsapp', account_id: ids.waA3 }, null),
    ]);
    const view = await getAiChannels(adminA);
    const answering = view.accounts.filter((a) => a.channel === 'whatsapp' && a.connection !== 'disconnected'
      && view.agents.some((g) => g.channels.includes('whatsapp') && !view.bindings.some((b) => b.agent_id === g.id && b.account_id === a.id && !b.enabled)));
    expect(answering).toEqual([]);
    expect((await columns()).auto_reply_enabled).toBe(false);
  });

  it('deletes an account’s rows with it, and the master switch is admin-only and audited', async () => {
    expect((await owner.query('SELECT count(*)::int AS n FROM ai_agent_account_bindings WHERE instagram_account_id=$1', [ids.igA2])).rows[0].n).toBeGreaterThan(0);
    await owner.query('DELETE FROM instagram_accounts WHERE id=$1', [ids.igA2]);
    expect((await owner.query('SELECT count(*)::int AS n FROM ai_agent_account_bindings WHERE instagram_account_id=$1', [ids.igA2])).rows[0].n).toBe(0);

    expect((await setAiActive(adminA, false)).ai_active).toBe(false);
    expect((await columns()).is_active).toBe(false);
    expect((await setAiActive(adminA, true)).ai_active).toBe(true);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='ai.master_switch'", [accountA])).rows[0].n).toBe(2);
    // B's switches never moved.
    expect(await columns(accountB)).toEqual({ is_active: true, auto_reply_enabled: true, instagram_auto_reply_enabled: true });
  });
});
