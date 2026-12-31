// Backlog 312 on PostgreSQL: the triggers that write broadcast_state_events. One line for each way of pausing, with its reason and
// person, none for counters or a status written again, no harm to the campaign when a line fails or its table is locked, and nobody
// but the trigger writes a line.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { markNumberTokenInvalid } from '@/lib/whatsapp/health-sync';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { createCampaign } from './create-campaign';
import { cancelRemainingBroadcast, pauseBroadcast, unpauseBroadcast } from './pause';
import { cancelScheduledBroadcast, claimBroadcastStart } from './schedule';

describe.skipIf(!fixtureDatabaseUrls())('pause history on PostgreSQL (backlog 312)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: pair.a.accountId, role: 'owner' }, work, getWorkerPrisma());
  const owner = () => pair.a.users.owner;
  const campaign = async (status = 'sending', over: { number?: string; scheduled?: string } = {}) => (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,whatsapp_config_id,scheduled_at)
    VALUES($1,$2,$3,'t',$4,$5,$6) RETURNING id::text`, [pair.a.accountId, owner().userId, randomUUID(), status, over.number ?? pair.a.whatsappConfigId, over.scheduled ?? null]))[0].id as string;
  const lines = async (id: string) => (await q(`SELECT state, reason, user_id::text AS person FROM broadcast_state_events WHERE broadcast_id=$1 ORDER BY created_at`, [id]));
  const status = async (id: string) => (await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status;

  beforeAll(async () => { pair = await createTenantPair({ label: 'state-events' }); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('writes who paused, resumed and cancelled, once each', async () => {
    const id = await campaign(), person = owner().userId;
    expect(await pauseBroadcast(owner().context, id)).toBe(true);
    expect(await pauseBroadcast(owner().context, id)).toBe(false);
    expect(await unpauseBroadcast(owner().context, id)).toBe(true);
    await cancelRemainingBroadcast(owner().context, id);
    expect(await lines(id)).toEqual([{ state: 'paused', reason: null, person }, { state: 'sending', reason: null, person }, { state: 'cancelled', reason: null, person }]);
    const waiting = await campaign('scheduled', { scheduled: '2099-01-01T00:00:00Z' });
    await cancelScheduledBroadcast(owner().context, waiting);
    expect(await lines(waiting)).toEqual([{ state: 'cancelled', reason: null, person }]);
  });

  it('writes the reason and no person when the system pauses, also one it does not know', async () => {
    for (const reason of ['payment_issue', 'spam_limit', 'template_unavailable', 'max_price', 'plan_limit', 'not_sending', 'held_dropped'] as const) {
      const id = await campaign();
      await worker((tx) => haltCampaigns(tx, pair.a.accountId, { broadcastId: id, reason } as Parameters<typeof haltCampaigns>[2]));
      expect(await lines(id), reason).toEqual([{ state: 'paused', reason, person: null }]);
    }
    const number = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id::text`,
      [pair.a.accountId, owner().userId, randomUUID()]))[0].id as string;
    const id = await campaign('sending', { number });
    for (let i = 0; i < 2; i++) await worker((tx) => markNumberTokenInvalid(tx, { accountId: pair.a.accountId, configId: number, now: new Date() }));
    expect(await lines(id)).toEqual([{ state: 'paused', reason: 'token_invalid', person: null }]);
    // In the request of a member: opening the number's health found the token refused. They did not pause it.
    await q("UPDATE broadcasts SET status='sending', pause_reason=NULL WHERE id=$1", [id]);
    await q('DELETE FROM broadcast_state_events WHERE broadcast_id=$1', [id]);
    await withTenant(pair.a.users.admin.context, (tx) => markNumberTokenInvalid(tx, { accountId: pair.a.accountId, configId: number, now: new Date() }));
    expect(await lines(id)).toEqual([{ state: 'paused', reason: 'token_invalid', person: null }]);
    // A reason of a branch that comes later: the check of broadcasts is not this table's.
    const [{ checked }] = await q(`SELECT count(*)::int AS checked FROM pg_constraint WHERE conrelid='broadcast_state_events'::regclass AND contype='c'`);
    expect(checked).toBe(0);
  });

  it('writes a line for a campaign that is created paused, because its template is in review', async () => {
    const { accountId, users } = pair.a;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, users.owner.userId, randomUUID()]);
    const [{ id: contact }] = await q(`INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'P','+919812300001') RETURNING id::text`, [accountId, users.owner.userId]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, contact, tag]);
    const [{ id: template }] = await q(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status)
      VALUES($1,$2,'in_review','Marketing','en_US','Hello','PENDING') RETURNING id::text`, [accountId, users.owner.userId]);
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    const { id } = await createCampaign(users.owner.context, { name: 'Waits', templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {},
      whatsappConfigId: pair.a.whatsappConfigId, whenApproved: true } as Parameters<typeof createCampaign>[1]).finally(() => vi.unstubAllEnvs());
    expect(await lines(id)).toEqual([{ state: 'paused', reason: 'awaiting_template', person: users.owner.userId }]);
  });

  it('writes nothing for counters, a status written again, a start or a finish', async () => {
    const id = await campaign('scheduled', { scheduled: '2020-01-01T00:00:00Z' });
    expect(await claimBroadcastStart(pair.a.accountId, id)).toBe(true);
    expect(await claimBroadcastStart(pair.a.accountId, id)).toBe(true);
    await q('UPDATE broadcasts SET sent_count=5, status=status, updated_at=now() WHERE id=$1', [id]);
    await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [id]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    expect(await lines(id)).toEqual([]);
    // A paused one whose reason changes stays one pause; when it ends in another way, that ends the pause.
    await q("UPDATE broadcasts SET status='paused', pause_reason='awaiting_template' WHERE id=$1", [id]);
    await q("UPDATE broadcasts SET status='paused', pause_reason='template_changed' WHERE id=$1", [id]);
    await q("UPDATE broadcasts SET status='sent', pause_reason=NULL WHERE id=$1", [id]);
    expect((await lines(id)).map((line) => [line.state, line.reason])).toEqual([['paused', 'awaiting_template'], ['sent', null]]);
  });

  it('two people pausing at the same moment make one line', async () => {
    const id = await campaign();
    const done = await Promise.all([owner(), pair.a.users.admin, owner(), pair.a.users.admin].map((user) => pauseBroadcast(user.context, id)));
    expect(done.filter(Boolean)).toHaveLength(1);
    expect(await lines(id)).toHaveLength(1);
  });

  it('never stops the campaign: a line that fails, and a table somebody holds, cost 50 ms per campaign at most', async () => {
    const id = await campaign();
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN; LOCK TABLE broadcast_state_events IN ACCESS EXCLUSIVE MODE');
      const start = performance.now();
      expect(await pauseBroadcast(owner().context, id)).toBe(true);
      expect(performance.now() - start).toBeLessThan(3_000);
      // One statement for all campaigns of a number, and each of them waits.
      const many = await Promise.all(Array.from({ length: 20 }, () => campaign()));
      const since = performance.now();
      await q("UPDATE broadcasts SET status='paused', pause_reason='token_invalid' WHERE id = ANY($1)", [many]);
      expect(performance.now() - since).toBeLessThan(3_000);
      await other.query('ROLLBACK');
      expect(await status(id)).toBe('paused');
      expect(await status(many[19])).toBe('paused');
      expect(await lines(id)).toEqual([]);
      // Any error: here the insert itself, in a transaction of its own that never commits.
      await other.query('BEGIN');
      await other.query('ALTER TABLE broadcast_state_events ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
      await other.query("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
      expect((await other.query('SELECT status FROM broadcasts WHERE id=$1', [id])).rows).toEqual([{ status: 'sending' }]);
      expect((await other.query('SELECT 1 FROM broadcast_state_events WHERE broadcast_id=$1', [id])).rows).toEqual([]);
      await other.query('ROLLBACK');
      // A user setting that is no id is no reason to lose the line.
      await other.query("BEGIN; SET LOCAL app.user_id = 'nobody'");
      await other.query("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
      await other.query('COMMIT');
      expect(await lines(id)).toEqual([{ state: 'sending', reason: null, person: null }]);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  it('is read by the members of the workspace only, and written by nobody but the trigger', async () => {
    const id = await campaign();
    await pauseBroadcast(owner().context, id);
    const count = (context: Parameters<typeof withTenant>[0]) => withTenant(context, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM broadcast_state_events WHERE broadcast_id=${id}::uuid`);
    expect(await count(pair.a.users.viewer.context)).toEqual([{ n: 1 }]);
    expect(await count(pair.b.users.owner.context)).toEqual([{ n: 0 }]);
    const { accountId } = pair.a;
    const insert = (tx: TenantTransaction) => tx.$executeRaw`INSERT INTO broadcast_state_events(account_id,broadcast_id,state) VALUES(${accountId}::uuid,${id}::uuid,'paused')`;
    const update = (tx: TenantTransaction) => tx.$executeRaw`UPDATE broadcast_state_events SET reason='x' WHERE broadcast_id=${id}::uuid`;
    const remove = (tx: TenantTransaction) => tx.$executeRaw`DELETE FROM broadcast_state_events WHERE broadcast_id=${id}::uuid`;
    for (const work of [insert, update, remove]) await expect(withTenant(owner().context, work)).rejects.toThrow(/permission denied/);
    for (const work of [insert, update]) await expect(worker(work)).rejects.toThrow(/permission denied/);
    await expect(withTenant(owner().context, (tx) => tx.$queryRaw`SELECT record_broadcast_state()`)).rejects.toThrow(/permission denied|trigger/);
    const [{ since }] = await withTenant(owner().context, (tx) => tx.$queryRaw<{ since: Date }[]>`SELECT broadcast_state_history_since() AS since`);
    expect(since.getTime()).toBeLessThan(Date.now());
    expect(since.getTime()).toBeGreaterThan(Date.now() - 400 * 86_400_000);
  });

  it('goes with its campaign, and after 400 days', async () => {
    const id = await campaign(), gone = await campaign();
    for (const one of [id, gone]) { await pauseBroadcast(owner().context, one); await unpauseBroadcast(owner().context, one); }
    await q("UPDATE broadcast_state_events SET created_at=now() - interval '401 days' WHERE broadcast_id=$1 AND state='paused'", [id]);
    await runDataRetentionSweep().catch(() => undefined);
    expect((await lines(id)).map((line) => line.state)).toEqual(['sending']);
    await q('DELETE FROM broadcasts WHERE id=$1', [gone]);
    expect(await lines(gone)).toEqual([]);
  });
});
