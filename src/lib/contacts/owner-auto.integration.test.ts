// v3.0-d on a real PostgreSQL: the assignee becomes the owner of a contact without one, by hand (inbox picker, bulk) and by rule
// (worker role); an owner is never replaced; both switches; tenancy; two assignments at once.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QuerySpec } from '@/lib/data/types';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { bulkConversationAction } from '@/lib/inbox/bulk-actions';
import { loadInboxSettings, saveInboxSettings } from '@/lib/inbox/inbox-settings';
import { applyInboundLifecycle, claimOnAgentReply } from '@/lib/inbox/lifecycle';
import { createRoutingRule, runReassign } from '@/lib/inbox/routing';
import { createScopedClient } from '@/lib/data/server';
import { executeQuery } from '@/lib/repositories/crm';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { ownerFromAssignment } from './owner-auto';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('automatic contact owner (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  const account = () => pair.a.accountId;
  const users = () => pair.a.users;

  const chat = async (contactId?: string) => {
    const contact = contactId ?? (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Owner',$3) RETURNING id::text AS id",
      [account(), users().owner.userId, `9195${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(3, '0')}`]))[0].id;
    // One chat per contact and number: a second one is on Instagram.
    const instagram = contactId ? (await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
      VALUES($1,$2,'owner_auto','enc',$3) RETURNING id::text AS id`, [account(), `17841${Date.now()}${serial}`, users().owner.userId]))[0].id : null;
    const [{ id }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,last_message_at,channel,instagram_account_id) VALUES($1,$2,$3,now(),$4,$5) RETURNING id::text AS id`,
      [account(), users().owner.userId, contact, instagram ? 'instagram' : 'whatsapp', instagram]);
    return { contactId: contact, conversationId: id };
  };
  const ownerOf = async (contactId: string) => (await q<{ id: string | null }>('SELECT owner_id::text AS id FROM contacts WHERE id=$1', [contactId]))[0].id;
  const activity = (contactId: string) => q('SELECT kind,actor_id::text AS actor,detail FROM contact_activity WHERE contact_id=$1 ORDER BY created_at', [contactId]);
  const assign = async (by: FixtureUser, conversationId: string, agentId: string | null) => {
    const spec: QuerySpec = { resource: 'conversations', operation: 'update', values: { assigned_agent_id: agentId }, filters: [{ field: 'id', op: 'eq', value: conversationId }] };
    expect((await executeQuery(spec, by.context, true)).error).toBeNull();
  };
  const setting = (on: boolean) => q(`INSERT INTO workspace_inbox_settings(account_id,auto_contact_owner) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET auto_contact_owner=$2`, [account(), on]);
  const auto = (ownerId: string, actor: string | null) => ({ kind: 'owner_changed', actor, detail: { owner_id: ownerId, auto: true } });

  beforeAll(async () => { pair = await createTenantPair({ label: 'v30d-owner' }); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', 'true');
    await q('DELETE FROM routing_rules WHERE account_id=$1', [account()]);
    await setting(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('does nothing while the setting or the switch is off', async () => {
    const { agent } = users();
    const c = await chat();
    await setting(false);
    await assign(agent, c.conversationId, agent.userId);
    await setting(true);
    await assign(agent, c.conversationId, null);
    vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', '');
    await assign(agent, c.conversationId, agent.userId);
    expect(await ownerOf(c.contactId)).toBeNull();
    expect(await activity(c.contactId)).toEqual([]);
  });

  it('the inbox picker sets it once; a later assignee, or none, changes nothing', async () => {
    const { admin, agent } = users();
    const c = await chat();
    await assign(admin, c.conversationId, agent.userId);
    expect(await ownerOf(c.contactId)).toBe(agent.userId);
    expect(await activity(c.contactId)).toEqual([auto(agent.userId, admin.userId)]);
    await assign(admin, c.conversationId, admin.userId);
    await assign(admin, c.conversationId, null);
    expect(await ownerOf(c.contactId)).toBe(agent.userId);
    expect(await activity(c.contactId)).toHaveLength(1);
  });

  it('a bulk assignment sets it for each contact without an owner', async () => {
    const { admin, agent } = users();
    const free = await chat(), owned = await chat();
    await q('UPDATE contacts SET owner_id=$2 WHERE id=$1', [owned.contactId, admin.userId]);
    const result = await bulkConversationAction({ ...admin.context, userId: admin.userId },
      { action: { type: 'assign', agentId: agent.userId }, target: { ids: [free.conversationId, owned.conversationId] } });
    expect(result.changed).toBe(2);
    expect([await ownerOf(free.contactId), await ownerOf(owned.contactId)]).toEqual([agent.userId, admin.userId]);
    expect([await activity(free.contactId), await activity(owned.contactId)]).toEqual([[auto(agent.userId, admin.userId)], []]);
  });

  it('a rule sets it as the worker; the hand-off to the next member does not replace it', async () => {
    const { admin, agent } = users();
    const rule = await createRoutingRule(admin.context, { name: 'Owner', enabled: true, conditions: {}, reassign_after_minutes: 5,
      assign_to: { mode: 'round_robin', user_ids: [agent.userId, admin.userId] } });
    const c = await chat();
    const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
      VALUES($1,$2,'customer','text','hello') RETURNING id::text AS id`, [account(), c.conversationId]);
    const { routedTo } = await applyInboundLifecycle({ accountId: account(), ...c, messageId, text: 'hello' });
    expect(routedTo).toBe(agent.userId);
    expect(await ownerOf(c.contactId)).toBe(agent.userId);
    expect(await activity(c.contactId)).toEqual([auto(agent.userId, null)]);
    const job = { conversationId: c.conversationId, ruleId: rule.id, assignee: agent.userId, cycle: 0, attempt: 0, assignedAt: new Date(Date.now() - 60_000).toISOString() };
    expect(await runReassign(account(), job)).toBe('reassigned');
    expect(await ownerOf(c.contactId)).toBe(agent.userId);
    expect(await activity(c.contactId)).toHaveLength(1);
  });

  it('claiming a chat by replying, and taking it over from the AI, set it; the worker client of flows does not', async () => {
    const { agent } = users();
    const replied = await chat(), taken = await chat(), flow = await chat();
    expect(await claimOnAgentReply(agent.context, replied.conversationId)).toBe(true);
    expect(await ownerOf(replied.contactId)).toBe(agent.userId);
    expect(await activity(replied.contactId)).toEqual([auto(agent.userId, agent.userId)]);

    // As POST /api/ai/autoreply/[conversationId] writes with assign_to_me, and as the assign action of flows does.
    const take = async (c: typeof taken, worker: boolean) => {
      const db = createScopedClient(worker ? { accountId: account(), role: 'owner' } : agent.context, undefined, worker);
      expect((await db.from('conversations').update({ bot_paused: true, assigned_agent_id: agent.userId }).eq('id', c.conversationId).eq('account_id', account())).error).toBeNull();
      expect((await q('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [c.conversationId]))[0].id).toBe(agent.userId);
    };
    await take(taken, false);
    await take(flow, true);
    expect([await ownerOf(taken.contactId), await ownerOf(flow.contactId)]).toEqual([agent.userId, null]);
  });

  it('two assignments at once set the owner once', async () => {
    const { admin, agent } = users();
    const first = await chat(), second = await chat(first.contactId);
    await Promise.all([assign(admin, first.conversationId, agent.userId), assign(admin, second.conversationId, admin.userId)]);
    expect([agent.userId, admin.userId]).toContain(await ownerOf(first.contactId));
    expect(await activity(first.contactId)).toHaveLength(1);
  });

  it("ignores another workspace's chat, and a failure leaves the caller's transaction usable", async () => {
    const { admin, agent, viewer } = users();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [pair.b.conversationId, pair.b.users.agent.userId]);
    const theirs = await ownerOf(pair.b.contactId);
    expect(await withTenant(admin.context, (tx) => ownerFromAssignment(tx, admin.context, [pair.b.conversationId], pair.b.users.agent.userId))).toEqual([]);
    expect(await ownerOf(pair.b.contactId)).toBe(theirs);

    // A viewer may not write the timeline or contacts: whatever refuses, the transaction goes on.
    const c = await chat();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.conversationId, agent.userId]);
    const after = await withTenant(viewer.context, async (tx) => {
      const ids = await ownerFromAssignment(tx, viewer.context, [c.conversationId], agent.userId);
      return { ids, still: await tx.$queryRaw<{ n: number; lock: string }[]>`SELECT 1 AS n,current_setting('lock_timeout') AS lock` };
    });
    expect(after).toMatchObject({ ids: [], still: [{ n: 1 }] });
    expect(await ownerOf(c.contactId)).toBeNull();
  });

  it('gives up on a contact another transaction holds, and the assignment stands', async () => {
    const { admin, agent } = users();
    const c = await chat();
    const holder = await fixtureOwnerPool().connect();
    try {
      await holder.query('BEGIN');
      // As an edit of the contact holds it. (FOR UPDATE, a deletion, would hold up the assignee's notification too.)
      await holder.query('SELECT 1 FROM contacts WHERE id=$1 FOR NO KEY UPDATE', [c.contactId]);
      await assign(admin, c.conversationId, agent.userId);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await q('SELECT assigned_agent_id::text AS id FROM conversations WHERE id=$1', [c.conversationId]))[0].id).toBe(agent.userId);
    expect(await ownerOf(c.contactId)).toBeNull();
  });

  it('the setting is saved by admins and kept by a save that leaves it out', async () => {
    const { admin } = users();
    const { auto_contact_owner, ...others } = await loadInboxSettings(admin.context);
    expect(auto_contact_owner).toBe(true);
    expect((await saveInboxSettings(admin.context, others)).auto_contact_owner).toBe(true);
    expect((await saveInboxSettings(admin.context, { ...others, auto_contact_owner: false })).auto_contact_owner).toBe(false);
  });
});
