/// <reference types="vite/client" />
// ie-c on a real PostgreSQL: assignment by workload ('fewest_open') in rules, team, basic and the reassign hand-off; off = round robin; tenancy.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { loadInboxSettings, saveInboxSettings } from './inbox-settings';
import { applyInboundLifecycle } from './lifecycle';
import { createRoutingRule, runReassign } from './routing';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('assignment by workload (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  let owner = '', admin = '', agent = '';
  const account = () => pair.a.accountId;

  const chat = async (assigned: string | null, over: { status?: string; spam?: boolean; accountId?: string } = {}) => {
    const accountId = over.accountId ?? account();
    const user = accountId === account() ? owner : pair.b.users.owner.userId;
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Load',$3) RETURNING id::text AS id",
      [accountId, user, `9198${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(3, '0')}`]);
    const [row] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,last_message_at,assigned_agent_id,status,spam_at)
      VALUES($1,$2,$3,now(),$4,$5,CASE WHEN $6 THEN now() END) RETURNING id::text AS id`,
      [accountId, user, contact.id, assigned, over.status ?? 'open', over.spam ?? false]);
    return { contactId: contact.id, conversationId: row.id };
  };
  const inbound = async () => {
    const c = await chat(null);
    const [message] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
      VALUES($1,$2,'customer','text','hello') RETURNING id::text AS id`, [account(), c.conversationId]);
    return { ...c, messageId: message.id, accountId: account(), text: 'hello' };
  };
  const route = async () => (await applyInboundLifecycle(await inbound())).routedTo;
  /** Gives each member this many open chats. */
  const load = async (counts: Record<string, number>) => {
    for (const [id, n] of Object.entries(counts)) for (let i = 0; i < n; i++) await chat(id);
  };
  const setting = (accountId: string, mode: string, method: string) => q(`INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode,auto_assign_method)
    VALUES($1,$2,$3) ON CONFLICT (account_id) DO UPDATE SET auto_assign_mode=$2,auto_assign_method=$3`, [accountId, mode, method]);
  const rule = (ids: string[], over: { reassign?: number; team?: string } = {}) => createRoutingRule(pair.a.users.admin.context, {
    name: 'Share', enabled: true, conditions: {}, reassign_after_minutes: over.reassign ?? null,
    assign_to: over.team ? { mode: 'team', team_id: over.team } : { mode: 'round_robin', user_ids: ids },
  });
  const cursorOf = async (id: string) => (await q<{ last: string | null }>('SELECT round_robin_last_user_id::text AS last FROM routing_rules WHERE id=$1', [id]))[0].last;
  const presence = (id: string, status: string, away = false) => q(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at,manual_away) VALUES($1,$2,$3,now(),$4)
    ON CONFLICT (account_id,user_id) DO UPDATE SET status=$3,last_seen_at=now(),manual_away=$4`, [account(), id, status, away]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'iec-load' });
    owner = pair.a.users.owner.userId; admin = pair.a.users.admin.userId; agent = pair.a.users.agent.userId;
  }, 120_000);
  beforeEach(async () => {
    process.env.ROUTING_WORKLOAD_ENABLED = 'true';
    await q('DELETE FROM routing_rules WHERE account_id=$1', [account()]);
    await q('DELETE FROM assignment_cursors WHERE account_id=$1', [account()]);
    await q('DELETE FROM member_presence WHERE account_id=$1', [account()]);
    await q('UPDATE conversations SET assigned_agent_id=NULL WHERE account_id=ANY($1::uuid[])', [[account(), pair.b.accountId]]);
    await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1', [account()]);
    await setting(account(), 'rules', 'fewest_open');
  });
  afterAll(async () => {
    delete process.env.ROUTING_WORKLOAD_ENABLED;
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('with the switch off a stored fewest_open still takes turns', async () => {
    delete process.env.ROUTING_WORKLOAD_ENABLED;
    await rule([owner, admin, agent]);
    await load({ [owner]: 3, [admin]: 2 });
    expect([await route(), await route(), await route(), await route()]).toEqual([owner, admin, agent, owner]);
  });

  it('gives the chat to the member with the fewest open chats; closed and spam chats do not count', async () => {
    await rule([owner, admin, agent]);
    await load({ [owner]: 2, [agent]: 1 });
    for (let i = 0; i < 3; i++) await chat(admin, { status: 'closed' });
    await chat(admin, { spam: true });
    expect(await route()).toBe(admin);
  });

  it('equal counts follow the list after the last member, and the position advances', async () => {
    const { id } = await rule([owner, admin, agent]);
    await q('UPDATE routing_rules SET round_robin_last_user_id=$2 WHERE id=$1', [id, owner]);
    expect(await route()).toBe(admin);
    expect(await cursorOf(id)).toBe(admin);
    // Now owner 0, admin 1, agent 0: the agent comes first after admin.
    expect(await route()).toBe(agent);
    expect(await route()).toBe(owner);
    expect(await cursorOf(id)).toBe(owner);
  });

  it('skips an away, a full and a demoted member however few chats they have; with nobody left the next rule decides', async () => {
    await rule([owner, admin, agent]);
    await load({ [owner]: 2, [admin]: 1 });
    await presence(agent, 'away', true);
    expect(await route()).toBe(admin);
    await q('UPDATE account_memberships SET max_open_conversations=2 WHERE account_id=$1 AND user_id=$2', [account(), admin]);
    // owner 2, admin 2 (full), agent away.
    expect(await route()).toBe(owner);
    await presence(agent, 'online');
    await q("UPDATE account_memberships SET role='viewer' WHERE account_id=$1 AND user_id=$2", [account(), agent]);
    try {
      expect(await route()).toBe(owner);
      await presence(owner, 'away', true);
      expect(await route()).toBeNull();
    } finally {
      await q("UPDATE account_memberships SET role='agent' WHERE account_id=$1 AND user_id=$2", [account(), agent]);
    }
  });

  it("a team rule uses the team's current members", async () => {
    const [team] = await q<{ id: string }>("INSERT INTO teams(account_id,name) VALUES($1,$2) RETURNING id::text AS id", [account(), `Load ${randomUUID().slice(0, 8)}`]);
    await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3),($1,$2,$4)', [account(), team.id, owner, admin]);
    await rule([], { team: team.id });
    await load({ [owner]: 1, [admin]: 2 });
    expect(await route()).toBe(owner);
    await q('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [team.id, owner]);
    expect(await route()).toBe(admin);
  });

  it('basic mode: the online member with the fewest open chats, equal counts in turn', async () => {
    await setting(account(), 'basic', 'fewest_open');
    await presence(owner, 'online');
    await presence(admin, 'online');
    await load({ [owner]: 2 });
    // The agent has none but is offline.
    expect([await route(), await route()]).toEqual([admin, admin]);
    // 2 and 2: whoever comes after admin in the stable order, which with two people is the owner.
    expect(await route()).toBe(owner);
    expect(await route()).toBe(admin);
    expect((await q<{ last: string }>('SELECT last_user_id::text AS last FROM assignment_cursors WHERE account_id=$1', [account()]))[0].last).toBe(admin);
  });

  it('the hand-off goes to the least busy other member, never back', async () => {
    const { id } = await rule([owner, admin, agent], { reassign: 5 });
    await load({ [admin]: 2, [agent]: 1 });
    const { conversationId } = await chat(owner);
    const payload = { conversationId, ruleId: id, assignee: owner, cycle: 0, attempt: 0, assignedAt: new Date(Date.now() - 60_000).toISOString() };
    // In turn it would be admin; owner has the fewest (1, this chat) but had it already.
    expect(await runReassign(account(), payload)).toBe('reassigned');
    expect(await q('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [conversationId])).toEqual([{ id: agent }]);
    await presence(admin, 'away', true);
    await presence(owner, 'away', true);
    expect(await runReassign(account(), { ...payload, assignee: agent, attempt: 1 })).toBe('no_member');
  });

  it('two workers on one rule do not give both chats to the same member', async () => {
    await rule([owner, admin, agent]);
    await load({ [owner]: 5 });
    const [one, two] = [await inbound(), await inbound()];
    const routed = await Promise.all([applyInboundLifecycle(one), applyInboundLifecycle(two)]);
    expect(routed.map((r) => r.routedTo).sort()).toEqual([admin, agent].sort());
  });

  it('waits for an assignment another rule or hand-off is making, and counts it', async () => {
    const { id } = await rule([owner, admin, agent], { reassign: 5 });
    await load({ [owner]: 5, [agent]: 1 });
    /** Runs `work` while another transaction holds the workspace's lock and gives `to` two chats. */
    const during = async <T,>(to: string, work: () => Promise<T>): Promise<T> => {
      const spare = [await chat(null), await chat(null)].map((c) => c.conversationId);
      const other = await fixtureOwnerPool().connect();
      try {
        await other.query('BEGIN');
        await other.query("SELECT pg_advisory_xact_lock(hashtextextended('routing_workload:' || $1, 0))", [account()]);
        await other.query('UPDATE conversations SET assigned_agent_id=$1 WHERE id=ANY($2::uuid[])', [to, spare]);
        const pending = work();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await other.query('COMMIT');
        return await pending;
      } finally {
        await other.query('ROLLBACK').catch(() => undefined);
        other.release();
      }
    };
    // Committed counts say admin (0); with the two chats on their way it is the agent (1).
    expect(await during(admin, route)).toBe(agent);
    // owner 5, admin 2, agent 2: with two more for admin the hand-off from the owner goes to the agent.
    const { conversationId } = await chat(owner);
    const payload = { conversationId, ruleId: id, assignee: owner, cycle: 0, attempt: 0, assignedAt: new Date(Date.now() - 60_000).toISOString() };
    expect(await during(admin, () => runReassign(account(), payload))).toBe('reassigned');
    expect(await q('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [conversationId])).toEqual([{ id: agent }]);
  });

  it("another workspace's chats and setting change nothing here", async () => {
    // The agent also works in B, with many open chats there.
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent') ON CONFLICT DO NOTHING", [pair.b.accountId, agent]);
    for (let i = 0; i < 4; i++) await chat(agent, { accountId: pair.b.accountId });
    await rule([owner, admin, agent]);
    await load({ [owner]: 1, [admin]: 1 });
    expect(await route()).toBe(agent);
    // B chose fewest_open, A takes turns.
    await setting(pair.b.accountId, 'rules', 'fewest_open');
    await setting(account(), 'rules', 'round_robin');
    expect(await route()).toBe(owner);
  });

  it('only admins change the method, unknown values are refused, and the worker reads it', async () => {
    await expect(q("UPDATE workspace_inbox_settings SET auto_assign_method='x' WHERE account_id=$1", [account()])).rejects.toMatchObject({ code: '23514' });
    const byAgent = await withTenant(pair.a.users.agent.context, (tx) =>
      tx.$executeRaw`UPDATE workspace_inbox_settings SET auto_assign_method='round_robin' WHERE account_id=${account()}::uuid`).catch(() => 0);
    expect(byAgent).toBe(0);
    const read = () => withTenant({ accountId: account(), role: 'owner' }, (tx) =>
      tx.$queryRaw<{ method: string }[]>`SELECT auto_assign_method AS method FROM workspace_inbox_settings`, getWorkerPrisma());
    expect(await read()).toEqual([{ method: 'fewest_open' }]);

    const { auto_assign_method, ...others } = await loadInboxSettings(pair.a.users.admin.context);
    expect(auto_assign_method).toBe('fewest_open');
    // A save without the key keeps it; with the key it changes.
    expect((await saveInboxSettings(pair.a.users.admin.context, others)).auto_assign_method).toBe('fewest_open');
    expect((await saveInboxSettings(pair.a.users.admin.context, { ...others, auto_assign_method: 'round_robin' })).auto_assign_method).toBe('round_robin');
  });
});
