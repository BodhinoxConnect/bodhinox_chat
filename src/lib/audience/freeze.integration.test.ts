// Freezing a segment as a list (v3.1-b) on PostgreSQL: the list is the segment at that moment, large ones go through
// the job exactly once, and nobody freezes or fills another workspace's list.
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCampaign } from '@/lib/broadcasts/create-campaign';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { AudienceFilterError, AudienceNotFoundError, compileAudienceFilter, LIST_NOT_READY, type AudienceFilter } from './filter';
import { FREEZE_JOB, freezeSegment, handleFreezeSegmentJob } from './freeze';
import { bulkContactAction } from '@/lib/contacts/bulk';
import { previewCampaignAudience } from '@/lib/commerce/email-campaigns';
import { withTenant } from '@/lib/db/tenant';
import { changeListMembers, deleteList, listLists } from './lists';
import { contactInSegment } from './membership';
import { createSegment, deleteSegment, previewAudience } from './segments';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const now = new Date('2027-03-22T10:00:00Z');
const first = { attempts: 1, maxAttempts: 3 };
let a: TenantFixture, b: TenantFixture;
let phone = 0;

const addContact = async (company: string, extra = '') => (await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,name,phone,company${extra && `,${extra}`})
  VALUES($1,$2,'Frozen',$3,$4${extra && ',now()'}) RETURNING id`, [a.accountId, a.context.userId, `1415556${String(++phone).padStart(4, '0')}`, company]))[0].id;
const members = async (listId: string) => (await q<{ id: string }>('SELECT contact_id AS id FROM contact_list_members WHERE list_id=$1', [listId])).map((r) => r.id).sort();
const stateOf = async (listId: string) => (await q<{ freeze_state: string | null }>('SELECT freeze_state FROM contact_lists WHERE id=$1', [listId]))[0]?.freeze_state;
const jobsOf = (listId: string) => q('SELECT type, tenant_id, payload, dedupe_key, max_attempts FROM jobs WHERE dedupe_key=$1', [`audience-freeze:${listId}`]);

/** A segment of the contacts with one company name: three people, one opted out and one blocked. */
async function seed(name: string) {
  const people = [await addContact(name), await addContact(name, 'opted_out_at'), await addContact(name, 'blocked_at')].sort();
  const segment = await createSegment(a.users.agent.context, { name, filter: { conditions: [{ field: 'company', op: 'contains', value: name }] } });
  return { segment, people };
}

describe.skipIf(!fixtureDatabaseUrls())('freeze a segment as a list on PostgreSQL (v3.1-b)', { timeout: 120_000 }, () => {
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'freeze' })); }, 120_000);
  afterAll(async () => {
    if (a && b) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('copies the people of that moment, opted-out ones too, and records who did it without a name', async () => {
    const { segment, people } = await seed('Alpha');
    const { list, queued } = await freezeSegment(a.users.agent.context, segment.id, now);
    expect([queued, list.name, list.member_count, list.freeze_state]).toEqual([false, 'Alpha 2027-03-22', 3, null]);
    expect(await members(list.id)).toEqual(people);
    await addContact('Alpha');
    expect(await members(list.id)).toEqual(people);
    expect(await jobsOf(list.id)).toEqual([]);
    expect(await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='segments.frozen' AND resource_id=$2", [a.accountId, list.id]))
      .toEqual([{ user_id: a.users.agent.userId, metadata: { segment_id: segment.id, list_id: list.id, members: 3 } }]);
    // The same day again: a second list, with today's four.
    const again = await freezeSegment(a.users.agent.context, segment.id, now);
    expect([again.list.name, again.list.member_count]).toEqual(['Alpha 2027-03-22 (2)', 4]);
  });

  it('keeps the date when a long name is cut', async () => {
    const { segment } = await seed('Beta');
    await q('UPDATE segments SET name=$2 WHERE id=$1', [segment.id, 'B'.repeat(100)]);
    const { list } = await freezeSegment(a.users.agent.context, segment.id, now);
    expect(list.name).toBe(`${'B'.repeat(89)} 2027-03-22`);
  });

  it('queues a large segment with its list, and the job fills it once', async () => {
    const { segment, people } = await seed('Gamma');
    const { list, queued } = await freezeSegment(a.users.agent.context, segment.id, now, 2);
    expect([queued, list.member_count, list.freeze_state]).toEqual([true, 0, 'pending']);
    expect(await members(list.id)).toEqual([]);
    expect((await listLists(a.users.viewer.context)).find((l) => l.id === list.id)?.freeze_state).toBe('pending');
    const payload = { listId: list.id, segmentId: segment.id };
    expect(await jobsOf(list.id)).toEqual([{ type: FREEZE_JOB, tenant_id: a.accountId, payload, dedupe_key: `audience-freeze:${list.id}`, max_attempts: 3 }]);
    // Switched off in between: a queued freeze still finishes.
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    await handleFreezeSegmentJob(a.accountId, payload, first);
    expect(await members(list.id)).toEqual(people);
    expect(await stateOf(list.id)).toBeNull();
    await addContact('Gamma');
    await handleFreezeSegmentJob(a.accountId, payload, first);
    expect(await members(list.id)).toEqual(people);
  });

  it('shows a copy that never finished as failed after 30 minutes, and a late job still fills it', async () => {
    const { segment, people } = await seed('Iota');
    const { list } = await freezeSegment(a.users.agent.context, segment.id, now, 0);
    const shown = async () => (await listLists(a.users.viewer.context)).find((l) => l.id === list.id)?.freeze_state;
    await q("UPDATE contact_lists SET created_at=now() - interval '29 minutes' WHERE id=$1", [list.id]);
    expect(await shown()).toBe('pending');
    await q("UPDATE contact_lists SET created_at=now() - interval '31 minutes' WHERE id=$1", [list.id]);
    expect(await shown()).toBe('failed');
    await handleFreezeSegmentJob(a.accountId, { listId: list.id, segmentId: segment.id }, first);
    expect(await shown()).toBeNull();
    expect(await members(list.id)).toEqual(people);
  });

  it('marks the list failed when the segment is gone, and does nothing when the list is', async () => {
    const { segment } = await seed('Delta');
    const [one, two] = [await freezeSegment(a.users.agent.context, segment.id, now, 0), await freezeSegment(a.users.agent.context, segment.id, now, 0)];
    expect(await deleteList(a.users.agent.context, two.list.id)).toBe(true);
    await handleFreezeSegmentJob(a.accountId, { listId: two.list.id, segmentId: segment.id }, first);
    await deleteSegment(a.users.agent.context, segment.id);
    await handleFreezeSegmentJob(a.accountId, { listId: one.list.id, segmentId: segment.id }, first);
    expect(await stateOf(one.list.id)).toBe('failed');
    expect(await members(one.list.id)).toEqual([]);
    await expect(handleFreezeSegmentJob(a.accountId, { listId: 'x', segmentId: segment.id }, first)).rejects.toThrow('Invalid freeze job');
  });

  it('retries another error and marks the list failed only on the last attempt', async () => {
    const { segment } = await seed('Epsilon');
    const { list } = await freezeSegment(a.users.agent.context, segment.id, now, 0);
    // The plan loses retargeting after the freeze was queued: not a filter error, so it is retried.
    await q(`UPDATE segments SET filter=$2::jsonb WHERE id=$1`, [segment.id, JSON.stringify({ conditions: [{ field: 'campaign', broadcastId: a.broadcastId, op: 'received' }] })]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [a.accountId]);
    try {
      const run = (attempts: number) => handleFreezeSegmentJob(a.accountId, { listId: list.id, segmentId: segment.id }, { attempts, maxAttempts: 3 });
      await expect(run(1)).rejects.toBeInstanceOf(PlanLimitError);
      expect(await stateOf(list.id)).toBe('pending');
      await expect(run(3)).rejects.toBeInstanceOf(PlanLimitError);
      expect(await stateOf(list.id)).toBe('failed');
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
    }
  });

  it('keeps workspaces apart and refuses a viewer', async () => {
    const { segment } = await seed('Zeta');
    await expect(freezeSegment(b.context, segment.id, now)).rejects.toBeInstanceOf(AudienceNotFoundError);
    await expect(freezeSegment(a.users.viewer.context, segment.id, now)).rejects.toThrow();
    const { list } = await freezeSegment(a.users.agent.context, segment.id, now, 0);
    await handleFreezeSegmentJob(b.accountId, { listId: list.id, segmentId: segment.id }, first);
    expect(await stateOf(list.id)).toBe('pending');
    expect(await members(list.id)).toEqual([]);
    expect(await listLists(b.context)).toEqual([]);
  });

  it('refuses a segment that cannot be used, one the plan archived, and one list too many', async () => {
    const { segment } = await seed('Eta');
    const lists = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM contact_lists WHERE account_id=$1 AND name LIKE 'Eta%'", [a.accountId]))[0].n;
    await q('UPDATE segments SET archived_at=now() WHERE id=$1', [segment.id]);
    await expect(freezeSegment(a.users.agent.context, segment.id, now)).rejects.toThrow(/archived/);
    await q('UPDATE segments SET archived_at=NULL WHERE id=$1', [segment.id]);
    const plan = `freeze_${randomUUID().slice(0, 8)}`;
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'Freeze','{}','{\"lists\":0}')", [plan]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [a.accountId, plan]);
    try {
      await expect(freezeSegment(a.users.agent.context, segment.id, now)).rejects.toBeInstanceOf(PlanLimitError);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
    await q('UPDATE segments SET filter=$2::jsonb WHERE id=$1', [segment.id, JSON.stringify({ conditions: [{ field: 'tags', op: 'has_any', tagIds: [randomUUID()] }] })]);
    await expect(freezeSegment(a.users.agent.context, segment.id, now)).rejects.toBeInstanceOf(AudienceFilterError);
    expect(await lists()).toBe(0);
  });

  it('never reads "not in" an unfinished or failed list as everyone: refused, matching nobody, unknown to a flow', async () => {
    const ctx = a.users.agent.context;
    const { segment, people } = await seed('Kappa');
    const { list } = await freezeSegment(ctx, segment.id, now, 0);
    const filterOf = (op: 'in_any' | 'in_none'): AudienceFilter => ({ conditions: [{ field: 'company', op: 'contains', value: 'Kappa' }, { field: 'list', op, listIds: [list.id] }] });
    const save = async (op: 'in_any' | 'in_none') => (await q<{ id: string }>(`INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4::jsonb) RETURNING id`,
      [a.accountId, a.context.userId, `Kappa ${op}`, JSON.stringify(filterOf(op))]))[0].id;
    const [notIn, isIn] = [await save('in_none'), await save('in_any')];
    const [{ id: templateId }] = await q<{ id: string }>(`INSERT INTO message_templates(account_id,user_id,name,body_text,status)
      VALUES($1,$2,'freeze_not_in','Hi','APPROVED') RETURNING id`, [a.accountId, a.context.userId]);
    const send = (audience: object) => createCampaign(ctx, { name: 'Not in', templateId, audience, variables: {} });
    const matched = () => withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT c.id::text FROM contacts c WHERE ${compileAudienceFilter(a.accountId, filterOf('in_none'))}`));
    const inSegment = (id: string) => withTenant(ctx, (tx) => contactInSegment(tx, a.accountId, id, people[0]));

    for (const state of ['pending', 'failed']) {
      await q('UPDATE contact_lists SET freeze_state=$2 WHERE id=$1', [list.id, state]);
      expect(await matched()).toEqual([]);
      expect([await inSegment(notIn), await inSegment(isIn)]).toEqual([null, null]);
      await expect(previewAudience(ctx, { segmentId: notIn })).rejects.toThrow(LIST_NOT_READY);
      await expect(send({ type: 'segment', segmentId: notIn })).rejects.toThrow(LIST_NOT_READY);
      await expect(send({ type: 'list', listId: list.id })).rejects.toThrow(LIST_NOT_READY);
      await expect(freezeSegment(ctx, notIn, now)).rejects.toThrow(LIST_NOT_READY);
      // The shop's email campaigns compile the filter without the check above.
      expect((await previewCampaignAudience(a.context, notIn)).audience).toBe(0);
    }
    await q("UPDATE contact_lists SET freeze_state='pending' WHERE id=$1", [list.id]);
    await handleFreezeSegmentJob(a.accountId, { listId: list.id, segmentId: segment.id }, first);
    const late = await addContact('Kappa late');
    expect((await matched()).map((r) => r.id)).toEqual([late]);
    expect([await inSegment(notIn), await inSegment(isIn)]).toEqual([false, true]);
    expect((await previewAudience(ctx, { segmentId: notIn })).total).toBe(1);
  });

  it('refuses to change the members of an unfinished or failed list, without waiting for the copy', async () => {
    const ctx = a.users.agent.context;
    const { segment, people } = await seed('Lambda');
    const extra = await addContact('Other');
    const { list } = await freezeSegment(ctx, segment.id, now, 0);
    const scope = { contactIds: [extra] };
    const refused = async () => {
      await expect(changeListMembers(ctx, list.id, { add: [extra] })).rejects.toThrow(LIST_NOT_READY);
      for (const type of ['add_to_list', 'remove_from_list'])
        await expect(bulkContactAction(ctx, { scope, action: { type, listId: list.id }, expected: 1 })).rejects.toThrow(LIST_NOT_READY);
    };
    // The running copy holds the row.
    const copy = await fixtureOwnerPool().connect();
    try {
      await copy.query('BEGIN');
      await copy.query('SELECT 1 FROM contact_lists WHERE id=$1 FOR UPDATE', [list.id]);
      await refused();
    } finally {
      await copy.query('ROLLBACK');
      copy.release();
    }
    await q("UPDATE contact_lists SET freeze_state='failed' WHERE id=$1", [list.id]);
    await refused();
    expect(await members(list.id)).toEqual([]);
    await q("UPDATE contact_lists SET freeze_state='pending' WHERE id=$1", [list.id]);
    await handleFreezeSegmentJob(a.accountId, { listId: list.id, segmentId: segment.id }, first);
    expect(await members(list.id)).toEqual(people);
    expect(await changeListMembers(ctx, list.id, { add: [extra] })).toEqual({ added: 1, removed: 0 });
    expect(await bulkContactAction(ctx, { scope, action: { type: 'remove_from_list', listId: list.id }, expected: 1 })).toEqual({ matched: 1, changed: 1 });
  });

  it('leaves opted-out and blocked people of a frozen list out of a campaign', async () => {
    const { segment, people } = await seed('Theta');
    const { list } = await freezeSegment(a.users.agent.context, segment.id, now);
    expect(list.member_count).toBe(3);
    const [{ id: templateId }] = await q<{ id: string }>(`INSERT INTO message_templates(account_id,user_id,name,body_text,status)
      VALUES($1,$2,'freeze_tpl','Hi','APPROVED') RETURNING id`, [a.accountId, a.context.userId]);
    const campaign = await createCampaign(a.users.agent.context, { name: 'Frozen', templateId, audience: { type: 'list', listId: list.id }, variables: {} });
    const sendable = await q<{ id: string }>('SELECT id FROM contacts WHERE id = ANY($1::uuid[]) AND opted_out_at IS NULL AND blocked_at IS NULL', [people]);
    expect(sendable).toHaveLength(1);
    expect(await q('SELECT contact_id AS id FROM broadcast_recipients WHERE broadcast_id=$1', [campaign.id])).toEqual(sendable);
  });
});
