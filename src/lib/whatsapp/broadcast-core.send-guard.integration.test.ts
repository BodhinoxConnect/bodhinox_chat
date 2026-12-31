// ie-a on PostgreSQL: a marketing campaign at night leaves its people pending with no outbound intent and one job at the
// opening time, then sends to each once; a person over the limit is a plain failed row; a utility campaign is never held.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ send: vi.fn(), finished: [] as string[] }));
vi.mock('@/lib/notifications/emit', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/emit')>()), notifyCampaignFinished: async (row: { status: string }) => { meta.finished.push(row.status); },
}));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: meta.send,
}));

import { createAdminClient } from '@/lib/data/admin';
import { pauseBroadcast, unpauseBroadcast } from '@/lib/broadcasts/pause';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { enqueueJob, finishJob, type Job } from '@/lib/jobs/queue';
import { campaignWaitsForQuietHours, retryStillWaits, WORK_DONE } from '@/lib/send-guard/campaign';
import { broadcastGuardKey, MARKETING_LIMIT_SKIP_MESSAGE } from '@/lib/send-guard/guard';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { createBroadcast, deliverBroadcast } from './broadcast-core';
import { planBroadcastResume } from './broadcast-resume';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountId = randomUUID(), userId = randomUUID(), tag = randomUUID();
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
// 22:00 in India and the 09:00 after it. In Dubai it is 20:30, still allowed.
const NIGHT = new Date(`${tomorrow}T16:30:00.000Z`);
const OPEN = new Date(NIGHT.getTime() + 11 * 3_600_000);
const seed = String(Date.now()).slice(-6);
let owner: pg.Client;
let phones = 0;
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const at = (time: Date) => { vi.useFakeTimers({ toFake: ['Date'], now: time }); };
const india = () => `+9198${seed}${String(phones++).padStart(2, '0')}`;
const dubai = () => `+97150${seed}${phones++ % 10}`;

const campaign = async (templateName: string, to: string[]) => {
  const { broadcastId, planned } = await createBroadcast(createAdminClient({ accountId, role: 'owner' }), accountId, userId,
    { name: 'Guard', templateName, recipients: to.map((phone) => ({ to: phone })) });
  await q('UPDATE broadcasts SET failed_tag_id=$2 WHERE id=$1', [broadcastId, tag]);
  return { id: broadcastId, contacts: planned.map((r) => r.contactId!) };
};
const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: accountId,
  payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
const people = (id: string) => q('SELECT r.status, r.error_message FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY c.phone', [id]);
const intents = async (id: string) => (await q('SELECT status FROM outbound_intents WHERE idempotency_key LIKE $1', [`${accountId}:broadcast:${id}:%`])).map((r) => r.status);
const status = async (id: string) => (await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status;
const ledger = async (contacts: string[]) => (await q('SELECT 1 FROM send_guard_ledger WHERE contact_id=ANY($1::uuid[])', [contacts])).length;
/** Jobs queued by a pass (not the campaign's first one). */
const queued = (id: string) => q("SELECT payload, run_at FROM jobs WHERE dedupe_key LIKE $1 AND dedupe_key NOT LIKE '%:initial' ORDER BY run_at", [`broadcast:${id}:%`]);
const limit = (value: number | null) => q(`INSERT INTO send_guard_settings(account_id,weekly_marketing_limit) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET weekly_marketing_limit=EXCLUDED.weekly_marketing_limit`, [accountId, value]);

describe.skipIf(!ownerUrl || !workerUrl)('campaign send guard on PostgreSQL (ie-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Campaign guard','test-only-hash')", [userId, `${userId}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Campaign guard',$2)", [accountId, userId]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')",
      [accountId, userId, `test-${accountId}`, encrypt('test-only-token')]);
    await q("INSERT INTO tags(id,account_id,user_id,name) VALUES($1,$2,$3,'Failed')", [tag, accountId, userId]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$2,'promo','en','Marketing','APPROVED','Come back'), ($1,$2,'notice','en','Utility','APPROVED','Your order')`, [accountId, userId]);
  });
  beforeEach(async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    meta.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await limit(null);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [accountId]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [accountId]);
      await q('DELETE FROM accounts WHERE id=$1', [accountId]);
      await q('DELETE FROM auth_users WHERE id=$1', [userId]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('holds everyone at night with a wake-up job, then sends to each once', async () => {
    await limit(1);
    const c = await campaign('promo', [india(), india()]);
    at(NIGHT);
    await pass(c.id);
    // Another pass meanwhile (Resume) finds the wake-up already waiting.
    await pass(c.id);
    expect(meta.send).not.toHaveBeenCalled();
    expect((await people(c.id)).map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(await intents(c.id)).toEqual([]);
    expect(await ledger(c.contacts)).toBe(0);
    expect((await q('SELECT status, delivery_locked_at FROM broadcasts WHERE id=$1', [c.id]))[0]).toEqual({ status: 'sending', delivery_locked_at: null });
    const jobs = await queued(c.id);
    const wakeUp = { payload: { broadcastId: c.id, scope: 'pending', throttles: 0 }, run_at: OPEN };
    expect(jobs).toEqual([wakeUp]);
    // Another media link is another wake-up, so the new link is not lost.
    await pass(c.id, { headerMediaUrl: 'https://cdn.example.test/new.jpg' });
    expect((await queued(c.id)).map((j) => j.payload.headerMediaUrl).sort()).toEqual(['https://cdn.example.test/new.jpg', undefined]);
    at(OPEN);
    await pass(c.id, jobs[0].payload);
    await pass(c.id, jobs[0].payload);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect((await people(c.id)).map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(await intents(c.id)).toEqual(['accepted', 'accepted']);
    expect(await ledger(c.contacts)).toBe(2);
  });

  it('queues another wake-up when the wake-up itself runs before the opening time (a slow worker clock)', async () => {
    const c = await campaign('promo', [india()]);
    at(NIGHT);
    await pass(c.id);
    const [first] = await q("SELECT id, payload FROM jobs WHERE dedupe_key LIKE $1", [`broadcast:${c.id}:guard:%`]);
    const early = new Date(OPEN.getTime() - 2_000);
    at(early);
    await handleJob({ id: first.id, type: 'broadcast.dispatch', tenant_id: accountId, payload: first.payload, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
    const later = await q("SELECT status, payload, run_at FROM jobs WHERE dedupe_key LIKE $1 AND id<>$2", [`broadcast:${c.id}:guard:%`, first.id]);
    expect(later).toEqual([{ status: 'pending', payload: first.payload, run_at: new Date(early.getTime() + 5_000) }]);
    at(OPEN);
    await pass(c.id, later[0].payload);
    expect((await people(c.id))[0].status).toBe('sent');
  });

  it('leaves people over the limit alone once a member pauses or cancels', async () => {
    const start = async () => {
      const c = await campaign('promo', [india(), india()]);
      for (const id of c.contacts) await q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,$3,'flow',$4)", [accountId, id, randomUUID(), NIGHT]);
      const plan = await planBroadcastResume(createAdminClient({ accountId, role: 'owner' }), accountId, c.id, 'pending');
      return { c, plan: plan.plan };
    };
    const deliver = (plan: Awaited<ReturnType<typeof start>>['plan'], shouldStop: () => Promise<boolean>) =>
      deliverBroadcast(createAdminClient({ accountId, role: 'owner' }), plan, { accountId, assertLease: () => {}, attemptId: randomUUID(), shouldStop });
    await limit(1);
    at(OPEN);
    const paused = await start();
    let checks = 0;
    expect(await deliver(paused.plan, async () => ++checks > 1)).toMatchObject({ stopped: true, sent: 0 });
    expect((await people(paused.c.id)).map((r) => r.status).sort()).toEqual(['failed', 'pending']);
    // Cancelled between the check and the update: the row keeps its state.
    const cancelled = await start();
    await deliver(cancelled.plan, async () => {
      await q("UPDATE broadcast_recipients SET status='cancelled' WHERE broadcast_id=$1", [cancelled.c.id]);
      return false;
    });
    expect((await people(cancelled.c.id)).map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
    expect(meta.send).not.toHaveBeenCalled();
  });

  it('gives back a slot taken just before the campaign stopped, but not one of an earlier attempt', async () => {
    await limit(1);
    at(OPEN);
    const db = createAdminClient({ accountId, role: 'owner' });
    const c = await campaign('promo', [india()]);
    const { plan } = await planBroadcastResume(db, accountId, c.id, 'pending');
    const stop = () => deliverBroadcast(db, plan, { accountId, assertLease: () => {}, attemptId: randomUUID(), shouldStop: async () => true });
    expect(await stop()).toMatchObject({ stopped: true });
    expect(await ledger(c.contacts)).toBe(0);
    await q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,$3,'campaign',$4)",
      [accountId, c.contacts[0], broadcastGuardKey(c.id, plan.planned[0].recipientRowId), OPEN]);
    expect(await stop()).toMatchObject({ stopped: true });
    expect(await ledger(c.contacts)).toBe(1);
  });

  it('sends to people whose own evening it still is and holds the rest', async () => {
    const c = await campaign('promo', [dubai(), india()]);
    at(NIGHT);
    await pass(c.id);
    // By number: India (91) first, then Dubai (971).
    expect((await people(c.id)).map((r) => r.status)).toEqual(['pending', 'sent']);
    expect((await queued(c.id)).map((j) => j.run_at)).toEqual([OPEN]);
  });

  it('keeps the wake-up of "Retry failed" apart from the wake-up of the pending people', async () => {
    const c = await campaign('promo', [india(), india()]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1 AND contact_id=$2", [c.id, c.contacts[0]]);
    at(NIGHT);
    await pass(c.id);
    await pass(c.id, { scope: 'failed', retryId: randomUUID() });
    const jobs = await queued(c.id);
    expect(jobs.map((j) => j.payload.scope).sort()).toEqual(['failed', 'pending']);
    expect(jobs.every((j) => j.payload.retryId === undefined)).toBe(true);
  });

  it('the wake-up of "Retry failed" tries only the people it held, not one Meta refused meanwhile', async () => {
    const c = await campaign('promo', [dubai(), india(), india()]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [c.id]);
    at(NIGHT);
    // In Dubai it is still evening: tried at once, and refused.
    meta.send.mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131000 }));
    await pass(c.id, { scope: 'failed', retryId: randomUUID(), [WORK_DONE]: randomUUID() });
    expect(meta.send).toHaveBeenCalledOnce();
    const held = (await q('SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=ANY($2::uuid[])', [c.id, c.contacts.slice(1)])).map((r) => r.id).sort();
    const [wakeUp, ...others] = await queued(c.id);
    expect(others).toEqual([]);
    expect([...wakeUp.payload.recipientIds].sort()).toEqual(held);
    expect(wakeUp.payload).not.toHaveProperty(WORK_DONE);
    at(OPEN);
    await pass(c.id, wakeUp.payload);
    expect(meta.send).toHaveBeenCalledTimes(3);
    // By number: the two in India, then Dubai.
    expect((await people(c.id)).map((r) => r.status)).toEqual(['sent', 'sent', 'failed']);
    // A new "Retry failed" still covers everybody who failed (by then it is day in Dubai too).
    at(new Date(OPEN.getTime() + 4 * 3_600_000));
    await pass(c.id, { scope: 'failed', retryId: randomUUID() });
    expect((await people(c.id)).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
  });

  it('"Retry failed" during quiet hours completes the campaign once, after its wake-ups', async () => {
    const c = await campaign('promo', [dubai(), india()]);
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [c.id]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [c.id]);
    await q("UPDATE broadcasts SET status='failed' WHERE id=$1", [c.id]);
    meta.finished.length = 0;
    at(NIGHT);
    await pass(c.id, { scope: 'failed', retryId: randomUUID() });
    // A pass of pending people that finds nobody does not end it either.
    await pass(c.id);
    expect([await status(c.id), meta.finished]).toEqual(['sending', []]);
    at(OPEN);
    const [wakeUp] = await q("UPDATE jobs SET status='done' WHERE dedupe_key LIKE $1 AND status='pending' RETURNING payload", [`broadcast:${c.id}:guard:%`]);
    await pass(c.id, wakeUp.payload);
    expect([await status(c.id), meta.finished, meta.send.mock.calls.length]).toEqual(['sent', ['sent'], 2]);
  });

  it('another pass does not end the campaign while the wake-up of a "Retry failed" runs, only once that one can run no more', async () => {
    const c = await campaign('promo', [india()]);
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [c.id]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [c.id]);
    await q("UPDATE broadcasts SET status='failed' WHERE id=$1", [c.id]);
    meta.finished.length = 0;
    at(NIGHT);
    await pass(c.id, { scope: 'failed', retryId: randomUUID() });
    const [wakeUp] = await q("UPDATE jobs SET status='running', attempts=1, lease_until=now() + interval '90 seconds' WHERE dedupe_key LIKE $1 RETURNING *", [`broadcast:${c.id}:guard:%`]);
    await pass(c.id);
    // Its worker died, but it has attempts left.
    await q("UPDATE jobs SET lease_until=now() - interval '1 second' WHERE id=$1", [wakeUp.id]);
    await pass(c.id);
    expect([await status(c.id), meta.finished]).toEqual(['sending', []]);
    // It never holds up itself.
    at(OPEN);
    await handleJob(wakeUp);
    expect([await status(c.id), meta.finished, meta.send.mock.calls.length]).toEqual(['sent', ['sent'], 1]);
    // Dead on its last attempt: it is not waited for.
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [c.id]);
    await q('UPDATE jobs SET attempts=max_attempts WHERE id=$1', [wakeUp.id]);
    await pass(c.id);
    expect([await status(c.id), meta.finished]).toEqual(['sent', ['sent', 'sent']]);
  });

  describe('two passes of "Retry failed" that end together', () => {
    const start = async (template = 'notice') => {
      const c = await campaign(template, [india()]);
      await q("DELETE FROM jobs WHERE payload->>'broadcastId'=$1", [c.id]);
      await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [c.id]);
      await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [c.id]);
      for (let i = 0; i < 2; i++) await enqueueJob('broadcast.dispatch', { broadcastId: c.id, scope: 'failed', retryId: randomUUID() }, { tenantId: accountId });
      meta.finished.length = 0;
      meta.send.mockClear();
      return c.id;
    };
    /** As the worker claims them, each under its own lease. */
    const claim = (id: string): Promise<Job[]> => q(`UPDATE jobs SET status='running', attempts=attempts+1, lease_token=gen_random_uuid(), lease_until=now() + interval '90 seconds'
      WHERE status='pending' AND payload->>'broadcastId'=$1 RETURNING *`, [id]);
    const result = async (id: string) => [await status(id), meta.finished, meta.send.mock.calls.length];

    it('end the campaign once: the second one does all its work before the first one\'s job is closed', async () => {
      const active = await start();
      for (const job of await claim(active)) await handleJob(job);
      expect(await result(active)).toEqual(['sent', ['sent'], 1]);

      // The same for the pass a held one queued.
      const held = await start('promo');
      await q("DELETE FROM jobs WHERE id=(SELECT id FROM jobs WHERE payload->>'broadcastId'=$1 LIMIT 1)", [held]);
      for (const time of [NIGHT, OPEN]) {
        at(time);
        for (const job of await claim(held)) await handleJob(job);
      }
      expect(await result(held)).toEqual(['sent', ['sent'], 1]);
    });

    it('end the campaign once while the workspace is suspended', async () => {
      await q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'test')", [accountId]);
      try {
        for (let round = 0; round < 4; round++) {
          const held = await start();
          await Promise.all((await claim(held)).map((job) => handleJob(job)));
          expect(await result(held)).toEqual(['failed', ['failed'], 0]);
        }
      } finally { await q('DELETE FROM account_lifecycle WHERE account_id=$1', [accountId]); }
    });

    it('one that fails after its work, or whose worker died then, runs again: it is waited for like any other', async () => {
      for (const again of [(job: Job) => finishJob(job, new Error('x')), (job: Job) => q("UPDATE jobs SET lease_until=now() - interval '1 second' WHERE id=$1", [job.id])]) {
        const id = await start();
        const [first, second] = await claim(id);
        expect(await retryStillWaits(accountId, id, first)).toBe(true);
        await again(first);
        await handleJob(second);
        await finishJob(second);
        expect(await result(id)).toEqual(['sending', [], 1]);
        await q("UPDATE jobs SET status='pending' WHERE id=$1", [first.id]);
        const [rerun] = await claim(id);
        expect(await retryStillWaits(accountId, id, second)).toBe(true);
        await handleJob(rerun);
        expect(await result(id)).toEqual(['sent', ['sent'], 1]);
      }
    });
  });

  it('a "Retry failed" held overnight and paused goes on after Resume: once per person, and the campaign completes once', async () => {
    const scope = { accountId, userId, role: 'owner' as const };
    const start = async () => {
      const c = await campaign('promo', [india(), india()]);
      await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [c.id]);
      await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [c.id]);
      await q("UPDATE broadcasts SET status='failed' WHERE id=$1", [c.id]);
      meta.finished.length = 0;
      meta.send.mockClear();
      at(NIGHT);
      await pass(c.id, { scope: 'failed', retryId: randomUUID() });
      return c.id;
    };
    /** Runs the campaign's waiting jobs as the worker does. */
    const work = async (id: string) => {
      const jobs = await q("UPDATE jobs SET status='running', attempts=attempts+1, lease_token=gen_random_uuid(), lease_until=now() + interval '90 seconds' WHERE status='pending' AND payload->>'broadcastId'=$1 RETURNING *", [id]);
      for (const job of jobs) {
        await handleJob(job);
        await finishJob(job);
      }
      return jobs.length;
    };
    const resume = async (id: string) => { expect(await unpauseBroadcast(scope, id)).toBe(true); await pass(id); };
    const sentTo = () => meta.send.mock.calls.map(([args]) => args.to).sort();

    const slept = await start();
    expect(await pauseBroadcast(scope, slept)).toBe(true);
    at(OPEN);
    expect(await work(slept)).toBe(1);
    expect([await status(slept), sentTo()]).toEqual(['paused', []]);
    await resume(slept);
    expect([await status(slept), meta.finished]).toEqual(['sending', []]);
    expect(await work(slept)).toBe(1);
    expect([await status(slept), meta.finished, new Set(sentTo()).size, sentTo().length]).toEqual(['sent', ['sent'], 2, 2]);
    expect(await work(slept)).toBe(0);

    // Paused in the middle of the wake-up: only who was not sent to yet is tried after Resume.
    // One at a time, or both are already under way when the pause comes.
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '');
    const midway = await start();
    at(OPEN);
    meta.send.mockImplementationOnce(async () => { await pauseBroadcast(scope, midway); return { messageId: `wamid.${randomUUID()}` }; });
    await work(midway);
    await resume(midway);
    await work(midway);
    expect([await status(midway), meta.finished.length, new Set(sentTo()).size, sentTo().length]).toEqual(['sent', 1, 2, 2]);
    expect((await people(midway)).map((r) => r.status)).toEqual(['sent', 'sent']);

    // Its wake-up had run before the pause: nothing is done again.
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [slept]);
    await q("UPDATE broadcast_recipients SET status='failed' WHERE broadcast_id=$1", [slept]);
    await pauseBroadcast(scope, slept);
    await unpauseBroadcast(scope, slept);
    expect(await work(slept)).toBe(0);
  });

  it('"Retry failed" over 1,000 people, all held, still goes on with the pending people in the morning', async () => {
    const c = await campaign('promo', [india(), india()]);
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [c.id]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1 AND contact_id=$2", [c.id, c.contacts[0]]);
    // One person 1,001 times: enough to be over the cap of a pass.
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,created_at)
      SELECT $1,$2,$3,'failed',now() - interval '1 hour' FROM generate_series(1,1000)`, [accountId, c.id, c.contacts[0]]);
    at(NIGHT);
    await pass(c.id, { scope: 'failed', retryId: randomUUID() });
    expect(meta.send).not.toHaveBeenCalled();
    const [wakeUp, ...others] = await q("SELECT payload FROM jobs WHERE status='pending' AND payload->>'broadcastId'=$1", [c.id]);
    expect(others).toEqual([]);
    // Only one of them now, to keep the test short.
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [c.id]);
    at(OPEN);
    await pass(c.id, { ...wakeUp.payload, recipientIds: wakeUp.payload.recipientIds.slice(0, 1) });
    const [pending] = await q("UPDATE jobs SET status='done' WHERE status='pending' AND payload->>'broadcastId'=$1 RETURNING payload", [c.id]);
    expect(pending.payload.scope).toBe('pending');
    await pass(c.id, pending.payload);
    expect([await status(c.id), meta.send.mock.calls.length]).toEqual(['sent', 2]);
  });

  it('knows when a pass would only hold people', async () => {
    const waits = async (template: string, to: string[]) => {
      const c = await campaign(template, to);
      const db = createAdminClient({ accountId, role: 'owner' });
      return campaignWaitsForQuietHours(db, accountId, c.id, { name: template, language: 'en' },
        () => db.from('broadcast_recipients').select('id, contact:contacts(phone,wa_user_id,opted_out_at,blocked_at)').eq('broadcast_id', c.id));
    };
    at(NIGHT);
    expect(await waits('promo', [india(), india()])).toBe(true);
    expect(await waits('promo', [india(), dubai()])).toBe(false);
    expect(await waits('notice', [india()])).toBe(false);
    at(OPEN);
    expect(await waits('promo', [india()])).toBe(false);
    at(NIGHT);
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    expect(await waits('promo', [india()])).toBe(false);
  });

  it('marks a person over the limit failed with the reason, no intent and no failure tag', async () => {
    const c = await campaign('promo', [india(), india()]);
    await limit(1);
    await q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,'earlier','flow',$3)", [accountId, c.contacts[0], NIGHT]);
    at(OPEN);
    await pass(c.id);
    expect((await q('SELECT status,error_message,error_code,outcome_uncertain_at FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [c.id, c.contacts[0]]))[0])
      .toEqual({ status: 'failed', error_message: MARKETING_LIMIT_SKIP_MESSAGE, error_code: null, outcome_uncertain_at: null });
    expect(await intents(c.id)).toEqual(['accepted']);
    expect(await q('SELECT 1 FROM contact_tags WHERE contact_id=ANY($1::uuid[])', [c.contacts])).toEqual([]);
    expect((await q('SELECT status FROM broadcasts WHERE id=$1', [c.id]))[0].status).toBe('sent');
  });

  it('frees the slot when Meta refuses or throttles, keeps it when the outcome is unclear', async () => {
    await limit(1);
    at(OPEN);
    const after = async (error: Error) => {
      const c = await campaign('promo', [india()]);
      meta.send.mockRejectedValueOnce(error);
      await pass(c.id);
      return [(await people(c.id))[0].status, await intents(c.id), await ledger(c.contacts)];
    };
    expect(await after(new MetaApiError('Refused', { httpStatus: 400, code: 131026 }))).toEqual(['failed', ['failed'], 0]);
    expect(await after(new MetaApiError('Slow down', { httpStatus: 400, code: 130429 }))).toEqual(['pending', ['failed'], 0]);
    expect(await after(new Error('socket hang up'))).toEqual(['failed', ['unknown'], 1]);
  });

  it('never holds or counts a utility campaign, and changes nothing with the switch off', async () => {
    await limit(1);
    at(NIGHT);
    const utility = await campaign('notice', [india()]);
    await pass(utility.id);
    expect((await people(utility.id))[0].status).toBe('sent');
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    const off = await campaign('promo', [india()]);
    await pass(off.id);
    expect((await people(off.id))[0].status).toBe('sent');
    expect(await queued(off.id)).toEqual([]);
    expect(await ledger([...utility.contacts, ...off.contacts])).toBe(0);
  });
});
