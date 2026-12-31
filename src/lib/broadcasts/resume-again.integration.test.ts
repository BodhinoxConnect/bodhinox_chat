// A campaign that is resumed runs its first job row again, with the same id. The job that goes on for it (its send window opens, Meta's
// rate limit, another pass at work) must be queued then too, although an earlier run left a finished one with the same key.
// Through the real roles, worker job, queue rows and Resume route on PostgreSQL; only the call to Meta and the clock are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createCampaign } from './create-campaign';
import { pauseBroadcast } from './pause';
import { lockBroadcastDelivery, unlockBroadcastDelivery } from './schedule';

const seed = String(Date.now()).slice(-6);
let phones = 0;
/** The runbook's question for campaigns that stand still (docs/deployment/railway.md). */
const STANDING_STILL = `SELECT b.account_id, b.id FROM broadcasts b WHERE b.status = 'sending' AND (b.waiting_until IS NULL OR b.waiting_until < now() - interval '1 hour') AND b.updated_at < now() - interval '1 hour'
  AND EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.account_id = b.account_id AND r.broadcast_id = b.id AND r.status = 'pending')
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id = b.account_id AND j.type = 'broadcast.dispatch' AND j.status IN ('pending','running') AND j.payload->>'broadcastId' = b.id::text)`;

describe.skipIf(!fixtureDatabaseUrls())('A campaign paused and resumed goes on, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, template = '', number = '';
  const accepted: string[] = [];
  let throttled = false;
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

  const at = async <T>(moment: string | Date, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(moment) });
    try { return await work(); } finally { vi.useRealTimers(); }
  };
  /** Three people, 09:00 to 21:00 in the workspace's zone (India) when it has a window. */
  const create = async (made: string, window = false) => {
    const { accountId, users: { owner } } = pair.a;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]);
    for (let i = 0; i < 3; i++) await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Again',$3) RETURNING id)
      INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1,id,$4 FROM c`, [accountId, owner.userId, `+9198${seed}${String(phones++).padStart(2, '0')}`, tag]);
    const { id } = await createCampaign(owner.context, { name: `Again ${randomUUID()}`, templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {},
      whatsappConfigId: number, ...(window ? { sendWindow: { start: 540, end: 1260 } } : {}) } as Parameters<typeof createCampaign>[1]);
    await q("UPDATE jobs SET run_at=$2 WHERE type='broadcast.dispatch' AND payload->>'broadcastId'=$1", [id, made]);
    return id as string;
  };
  const jobs = async (id: string) => q("SELECT id::text, run_at, payload, dedupe_key FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at", [id]);
  /** Runs the campaign's jobs that are due at a moment, as the queue would. */
  const work = (id: string, moment: string | Date) => at(moment, async () => {
    const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2
      RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, new Date(moment)]);
    for (const job of due) await handleJob({ ...job, lease_token: randomUUID() });
    return due.length;
  });
  const pause = (id: string) => pauseBroadcast(pair.a.users.owner.context, id);
  /** Presses Resume; its job is due at `moment`. */
  const resume = async (id: string, moment: string) => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    expect((await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope: 'pending' }), { id })).status).toBe(202);
    await q("UPDATE jobs SET run_at=$2 WHERE status='pending' AND dedupe_key=$1", [`broadcast:${id}:initial`, moment]);
  };
  const status = async (id: string) => (await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status;
  const everybodyOnce = async (id: string) => {
    expect(accepted).toHaveLength(3);
    expect(new Set(accepted).size).toBe(3);
    expect(await status(id)).toBe('sent');
    expect(await jobs(id)).toEqual([]);
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'resumeagain' });
    const { accountId, users: { owner } } = pair.a;
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [accountId]);
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone", [accountId]);
    number = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id::text`, [accountId, owner.userId, `again-${accountId}`, `waba-${accountId}`, encrypt('test-only-token')]))[0].id;
    template = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'again_promo','en','Marketing','APPROVED','Our sale is on',$3) RETURNING id::text`, [accountId, owner.userId, `waba-${accountId}`]))[0].id;
  });
  beforeEach(() => {
    accepted.length = 0;
    throttled = false;
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).split('/').pop() !== 'messages') throw new Error('unexpected request');
      if (throttled) return Response.json({ error: { message: '(#130429) slow down', code: 130429 } }, { status: 429 });
      accepted.push(JSON.parse(String(init?.body)).to);
      return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('made at 22:00, paused, its 09:00 job ran while paused, resumed the second night: it goes out the next morning', async () => {
    const id = await create('2027-06-01T16:30:00Z', true);
    await work(id, '2027-06-01T16:30:00Z');
    expect((await jobs(id)).map((j) => j.run_at.toISOString())).toEqual(['2027-06-02T03:30:00.000Z']);
    await pause(id);
    expect(await work(id, '2027-06-02T03:30:00Z')).toBe(1);
    expect(await jobs(id)).toEqual([]);
    await resume(id, '2027-06-02T16:30:00Z');
    await q("UPDATE jobs SET payload=payload || '{\"headerMediaUrl\":\"https://files.example/new.png\"}' WHERE dedupe_key=$1", [`broadcast:${id}:initial`]);
    await work(id, '2027-06-02T16:30:00Z');
    // The new time and what the new run carries, not what the finished job had.
    expect(await jobs(id)).toMatchObject([{ run_at: new Date('2027-06-03T03:30:00Z'), payload: { headerMediaUrl: 'https://files.example/new.png' } }]);
    expect(accepted).toEqual([]);
    await work(id, '2027-06-03T03:30:00Z');
    await everybodyOnce(id);
  });

  it('slowed down by Meta, paused, resumed and slowed down again: it still goes on by itself', async () => {
    const id = await create('2027-06-01T06:00:00Z');
    throttled = true;
    await work(id, '2027-06-01T06:00:00Z');
    expect(await jobs(id)).toHaveLength(1);
    await pause(id);
    expect(await work(id, '2027-06-01T08:00:00Z')).toBe(1);
    await resume(id, '2027-06-01T09:00:00Z');
    await work(id, '2027-06-01T09:00:00Z');
    const [next, ...more] = await jobs(id);
    expect(more).toEqual([]);
    expect(next).toMatchObject({ dedupe_key: expect.stringContaining(':throttled:'), payload: { throttles: 1 } });
    expect(next.run_at.getTime()).toBeGreaterThan(Date.parse('2027-06-01T09:00:00Z'));
    throttled = false;
    await work(id, next.run_at);
    await everybodyOnce(id);
  });

  it('another pass at work both times: the job that comes back a minute later is queued both times', async () => {
    const id = await create('2027-06-01T06:00:00Z');
    const whileLocked = async (moment: string) => {
      const lock = (await lockBroadcastDelivery(pair.a.accountId, id))!;
      expect(lock).toBeTruthy();
      await work(id, moment);
      await unlockBroadcastDelivery(pair.a.accountId, id, lock);
    };
    await whileLocked('2027-06-01T06:00:00Z');
    expect((await jobs(id)).map((j) => j.run_at.toISOString())).toEqual(['2027-06-01T06:01:00.000Z']);
    await pause(id);
    await work(id, '2027-06-01T06:01:00Z');
    await resume(id, '2027-06-01T07:00:00Z');
    await whileLocked('2027-06-01T07:00:00Z');
    expect((await jobs(id)).map((j) => j.run_at.toISOString())).toEqual(['2027-06-01T07:01:00.000Z']);
    await work(id, '2027-06-01T07:01:00Z');
    await everybodyOnce(id);
  });

  it('a campaign already left standing still is found by the runbook\'s question, and Resume gets it going', async () => {
    const id = await create('2027-06-01T16:30:00Z', true);
    await work(id, '2027-06-01T16:30:00Z');
    await pause(id);
    await work(id, '2027-06-02T03:30:00Z');
    // What the old Resume left: sending, people waiting, both jobs finished, nothing queued.
    await q("UPDATE broadcasts SET status='sending', paused_at=NULL, pause_reason=NULL WHERE id=$1", [id]);
    // Without the hour it gives a campaign: the database writes updated_at itself.
    const found = async () => (await q(STANDING_STILL.replaceAll("interval '1 hour'", "interval '0'"))).some((row) => row.id === id);
    expect(await found()).toBe(true);
    await resume(id, '2027-06-03T16:30:00Z');
    expect(await found()).toBe(false);
    await work(id, '2027-06-03T16:30:00Z');
    await work(id, '2027-06-04T03:30:00Z');
    await everybodyOnce(id);
  });
});
