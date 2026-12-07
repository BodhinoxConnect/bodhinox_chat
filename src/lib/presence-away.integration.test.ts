// The member's own Away switch on PostgreSQL (migration 20270119000000): set through the real route
// with a live session, kept by touch_presence heartbeats, cleared back to online, own row only,
// one workspace only, and honoured by 'basic' auto-assignment. Runs against the disposable local
// test database only (test:all:local and CI).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { applyInboundLifecycle } from '@/lib/inbox/lifecycle';
import { assignConversations } from '@/lib/inbox/conversation-actions';
import { createRoutingRule, runReassign } from '@/lib/inbox/routing';
import { nextRoundRobinAgent } from '@/lib/automations/round-robin';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { readManualAway, writeManualAway } from './presence-away';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();

type Row = { status: string; manual_away: boolean; last_seen_at: Date };

describe.skipIf(!databases)('member Away switch on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let route: typeof import('@/app/api/presence/away/route');

  const row = async (accountId: string, userId: string): Promise<Row | undefined> =>
    (await fixtureOwnerPool().query<Row>('SELECT status,manual_away,last_seen_at FROM member_presence WHERE account_id=$1 AND user_id=$2',
      [accountId, userId])).rows[0];
  const heartbeat = (ctx: TenantContext, status: 'online' | 'away' = 'online') =>
    withTenant(ctx, (tx) => tx.$executeRaw`SELECT touch_presence(${status})`);
  const call = async (method: 'GET' | 'PUT', ctx: { userId: string; email: string; role: 'owner' | 'admin' | 'agent' | 'viewer'; context: TenantContext }, body?: unknown) => {
    const response = await callRoute(method === 'GET' ? route.GET : route.PUT, await signedRequest(ctx, method, '/api/presence/away', body));
    return { status: response.status, body: await response.json() as { away?: boolean; error?: string } };
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'away' });
    route = await import('@/app/api/presence/away/route');
  }, 120_000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('lets a member (a viewer too) set their own Away through the route, and read it back', async () => {
    const viewer = pair.a.users.viewer;
    expect(await call('GET', viewer)).toEqual({ status: 200, body: { away: false } });
    expect(await call('PUT', viewer, { away: true })).toEqual({ status: 200, body: { away: true } });
    expect(await call('GET', viewer)).toEqual({ status: 200, body: { away: true } });
    expect(await row(pair.a.accountId, viewer.userId)).toMatchObject({ status: 'away', manual_away: true });
    // A body naming another member is refused and changes nothing.
    const owner = pair.a.users.owner;
    expect((await call('PUT', viewer, { away: true, user_id: owner.userId })).status).toBe(400);
    expect(await row(pair.a.accountId, owner.userId)).toMatchObject({ status: 'online', manual_away: false });
    await call('PUT', viewer, { away: false });
  });

  it('keeps status away on every heartbeat, from any tab or device, until the member clears it', async () => {
    const agent = pair.a.users.agent;
    await heartbeat(agent.context);
    await writeManualAway(agent.context, true);
    const before = await row(pair.a.accountId, agent.userId);
    expect(before).toMatchObject({ status: 'away', manual_away: true });
    await fixtureOwnerPool().query("UPDATE member_presence SET last_seen_at=now() - interval '1 minute' WHERE account_id=$1 AND user_id=$2",
      [pair.a.accountId, agent.userId]);
    await heartbeat(agent.context, 'online');
    const after = await row(pair.a.accountId, agent.userId);
    expect(after).toMatchObject({ status: 'away', manual_away: true });
    expect(after!.last_seen_at.getTime()).toBeGreaterThan(Date.now() - 30_000);

    // Clearing it: online again at once, and heartbeats report activity as before.
    await writeManualAway(agent.context, false);
    expect(await row(pair.a.accountId, agent.userId)).toMatchObject({ status: 'online', manual_away: false });
    await heartbeat(agent.context, 'away');
    expect(await row(pair.a.accountId, agent.userId)).toMatchObject({ status: 'away', manual_away: false });
    await heartbeat(agent.context, 'online');
    expect(await row(pair.a.accountId, agent.userId)).toMatchObject({ status: 'online', manual_away: false });
  });

  it('never touches another member’s row: the app role can write only its own presence', async () => {
    const agent = pair.a.users.agent, admin = pair.a.users.admin;
    await heartbeat(admin.context);
    const changed = await withTenant(agent.context, (tx) =>
      tx.$executeRaw`UPDATE member_presence SET manual_away=true,status='away' WHERE account_id=${pair.a.accountId}::uuid AND user_id=${admin.userId}::uuid`);
    expect(changed).toBe(0);
    await writeManualAway(agent.context, true);
    expect(await row(pair.a.accountId, admin.userId)).toMatchObject({ status: 'online', manual_away: false });
    await writeManualAway(agent.context, false);
  });

  it('stays in one workspace: another account cannot read or change it', async () => {
    const agentA = pair.a.users.agent, ownerB = pair.b.users.owner;
    await writeManualAway(agentA.context, true);
    // B's owner reads their own switch only, and changing it leaves A's rows as they were.
    expect(await call('GET', ownerB)).toEqual({ status: 200, body: { away: false } });
    expect((await call('PUT', ownerB, { away: true })).status).toBe(200);
    expect(await row(pair.a.accountId, agentA.userId)).toMatchObject({ status: 'away', manual_away: true });
    expect(await row(pair.a.accountId, ownerB.userId)).toBeUndefined();
    // Tenant B's scope sees no A row, and cannot update one.
    const seen = await withTenant(ownerB.context, (tx) =>
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM member_presence WHERE user_id=${agentA.userId}::uuid`);
    expect(seen[0].n).toBe(0);
    const changed = await withTenant(ownerB.context, (tx) =>
      tx.$executeRaw`UPDATE member_presence SET manual_away=false WHERE user_id=${agentA.userId}::uuid`);
    expect(changed).toBe(0);
    // A member's switch is per workspace: A's agent reading in B's scope sees nothing set.
    expect(await readManualAway({ accountId: pair.b.accountId, userId: agentA.userId, role: 'agent' })).toBe(false);
    expect(await row(pair.a.accountId, agentA.userId)).toMatchObject({ manual_away: true });
    await writeManualAway(agentA.context, false);
    await writeManualAway(ownerB.context, false);
  });

  it('basic auto-assignment skips an away member, and picks them again once they are back', async () => {
    const a = pair.a, pool = fixtureOwnerPool();
    const agent = a.users.agent, admin = a.users.admin;
    await pool.query(`INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode) VALUES($1,'basic')
      ON CONFLICT (account_id) DO UPDATE SET auto_assign_mode='basic'`, [a.accountId]);
    // Only the agent and the admin are online.
    await pool.query("DELETE FROM member_presence WHERE account_id=$1", [a.accountId]);
    await heartbeat(agent.context);
    await heartbeat(admin.context);
    await writeManualAway(agent.context, true);
    // A later heartbeat from the agent's other device must not make them assignable.
    await heartbeat(agent.context, 'online');

    let n = 0;
    const inbound = async () => {
      const contact = (await pool.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
        [a.accountId, a.users.owner.userId, `91000${String(Date.now()).slice(-5)}${String(n++).padStart(2, '0')}`, 'Away test'])).rows[0].id as string;
      const conversation = (await pool.query(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at)
        VALUES($1,$2,$3,$4,now()) RETURNING id`, [a.accountId, a.users.owner.userId, contact, a.whatsappConfigId])).rows[0].id as string;
      const message = (await pool.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
        VALUES($1,$2,'customer','text','hello') RETURNING id`, [a.accountId, conversation])).rows[0].id as string;
      return (await applyInboundLifecycle({ accountId: a.accountId, conversationId: conversation, contactId: contact, messageId: message, text: 'hello' })).routedTo;
    };

    const whileAway = [await inbound(), await inbound(), await inbound()];
    expect(whileAway).toEqual([admin.userId, admin.userId, admin.userId]);

    await writeManualAway(agent.context, false);
    const back = [await inbound(), await inbound()];
    expect(back).toContain(agent.userId);
  });

  // D2 beyond 'basic': rules mode, rule reassignment and round-robin automations skip an away
  // member too, but a person assigning a chat by hand still can.
  let seq = 0;
  const newConversation = async () => {
    const a = pair.a, pool = fixtureOwnerPool();
    const contact = (await pool.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
      [a.accountId, a.users.owner.userId, `92000${String(Date.now()).slice(-5)}${String(seq++).padStart(2, '0')}`, 'Away rules test'])).rows[0].id as string;
    const conversation = (await pool.query(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at)
      VALUES($1,$2,$3,$4,now()) RETURNING id`, [a.accountId, a.users.owner.userId, contact, a.whatsappConfigId])).rows[0].id as string;
    const message = (await pool.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
      VALUES($1,$2,'customer','text','hello') RETURNING id`, [a.accountId, conversation])).rows[0].id as string;
    return { contact, conversation, message };
  };
  const assignedTo = async (conversationId: string) =>
    (await fixtureOwnerPool().query('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [conversationId])).rows[0].id as string | null;

  it('rules mode and rule reassignment skip an away member', async () => {
    const a = pair.a, pool = fixtureOwnerPool();
    const { owner, admin, agent } = a.users;
    await pool.query(`INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode) VALUES($1,'rules')
      ON CONFLICT (account_id) DO UPDATE SET auto_assign_mode='rules'`, [a.accountId]);
    await pool.query('DELETE FROM routing_rules WHERE account_id=$1', [a.accountId]);
    const rule = await createRoutingRule(admin.context, { name: 'Away rotation', enabled: true, conditions: {}, reassign_after_minutes: 5,
      assign_to: { mode: 'round_robin', user_ids: [agent.userId, admin.userId, owner.userId] } });
    await writeManualAway(agent.context, true);
    try {
      const routed: (string | null)[] = [];
      for (let i = 0; i < 4; i++) {
        const { contact, conversation, message } = await newConversation();
        routed.push((await applyInboundLifecycle({ accountId: a.accountId, conversationId: conversation, contactId: contact, messageId: message, text: 'hello' })).routedTo);
      }
      expect(routed).not.toContain(agent.userId);
      expect(new Set(routed)).toEqual(new Set([admin.userId, owner.userId]));

      // Unanswered with the owner: the hand-off goes past the away agent to the admin.
      const { conversation } = await newConversation();
      await pool.query('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conversation, owner.userId]);
      const outcome = await runReassign(a.accountId, {
        conversationId: conversation, ruleId: rule.id, assignee: owner.userId, cycle: 0, attempt: 0,
        assignedAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(outcome).toBe('reassigned');
      expect(await assignedTo(conversation)).toBe(admin.userId);
    } finally {
      await writeManualAway(agent.context, false);
      await pool.query('DELETE FROM routing_rules WHERE account_id=$1', [a.accountId]);
    }
  });

  it('round-robin automations skip an away member', async () => {
    const a = pair.a;
    const { owner, admin, agent } = a.users;
    await writeManualAway(agent.context, true);
    try {
      const picks = [];
      for (let i = 0; i < 6; i++) picks.push(await nextRoundRobinAgent(a.accountId));
      expect(picks).not.toContain(agent.userId);
      expect(new Set(picks)).toEqual(new Set([owner.userId, admin.userId]));
    } finally {
      await writeManualAway(agent.context, false);
    }
    const back = [];
    for (let i = 0; i < 3; i++) back.push(await nextRoundRobinAgent(a.accountId));
    expect(back).toContain(agent.userId);
  });

  it('a person can still assign a chat by hand to an away member', async () => {
    const a = pair.a;
    const { admin, agent } = a.users;
    await writeManualAway(agent.context, true);
    try {
      const { conversation } = await newConversation();
      const changed = await withTenant(admin.context, (tx) => assignConversations(tx, a.accountId, [conversation], agent.userId));
      expect(changed).toEqual([conversation]);
      expect(await assignedTo(conversation)).toBe(agent.userId);
    } finally {
      await writeManualAway(agent.context, false);
    }
  });
});
