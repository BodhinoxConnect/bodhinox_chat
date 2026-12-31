// Backlog 79 on PostgreSQL, through the real roles, row-level security, worker job, queue rows and routes: a number's own daily
// limit, the check before every send and the wait for the next day. Only the call to Meta and the clock are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { Prisma } from '@prisma/client';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { outboundMessagesCommitted, requireCampaignSendRoom } from '@/lib/billing/limits';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createCampaign } from './create-campaign';
import { addApiCampaignRecipients } from './api-campaign';
import { readGate, requireRoomInNewMonth, startDay, takePlace } from './daily-limit';
import { createAdminClient } from '@/lib/data/admin';
import { cancelRemainingBroadcast, pauseBroadcast, unpauseBroadcast } from './pause';
import { localDay } from './send-window';

const seed = String(Date.now()).slice(-6);
let phones = 0;
const ZONE = 'Asia/Kolkata';

describe.skipIf(!fixtureDatabaseUrls())('Own daily limit on PostgreSQL (backlog 79)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let number = '', foreign = '', template = '', offer = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** Everyone Meta was asked to send to, and everyone it accepted, in order. */
  const calls: string[] = [], accepted: string[] = [];
  let answer: (to: string) => Response | Promise<Response>;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const refuse = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) no`, code } }, { status });
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: pair.a.accountId, role: 'owner' }, work, getWorkerPrisma());

  const create = async (count: number, over: Record<string, unknown> = {}) => {
    const { accountId, users: { owner } } = pair.a;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]);
    const targets: string[] = [], contacts: string[] = [];
    for (let i = 0; i < count; i++) {
      const phone = `+919${seed}${String(phones++).padStart(3, '0')}`;
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text', [accountId, owner.userId, `P${phones}`, phone]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
      targets.push(phone.slice(1));
      contacts.push(id);
    }
    const { id } = await createCampaign(owner.context, { name: `Daily ${randomUUID()}`, templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {}, whatsappConfigId: number, ...over } as Parameters<typeof createCampaign>[1]);
    for (const [i, contact] of contacts.entries())
      await q("UPDATE broadcast_recipients SET created_at=now() - interval '1 second' + $3 * interval '1 millisecond' WHERE broadcast_id=$1 AND contact_id=$2", [id, contact, i]);
    return { id: id as string, targets, contacts };
  };
  /** The worker at a moment: runs every job of the campaign that is due then, as the queue would. */
  const work = async (id: string, at = new Date()) => {
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    try {
      const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2
        RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, at]);
      for (const job of due) {
        await handleJob({ ...job, lease_token: randomUUID() });
        await q("UPDATE jobs SET updated_at=clock_timestamp() WHERE id=$1 AND status='done'", [job.id]);
      }
      return due.length;
    } finally { vi.useRealTimers(); }
  };
  const jobs = (id: string) => q("SELECT run_at, payload FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at", [id]);
  const campaign = async (id: string) => (await q('SELECT status, pause_reason, waiting_until, waiting_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const states = async (id: string) => (await q('SELECT status FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at', [id])).map((r) => r.status);
  const limit = (perDay: number | null) => q(`INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,$3)
    ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET per_day=EXCLUDED.per_day`, [pair.a.accountId, number, perDay]);
  const taken = async (day = localDay(new Date(), ZONE)) => (await q('SELECT taken FROM campaign_number_days WHERE whatsapp_config_id=$1 AND day=$2::date', [number, day]))[0]?.taken ?? 0;
  const alerts = (id: string) => q('SELECT DISTINCT title, body, dedupe_key FROM notifications WHERE account_id=$1 AND link=$2', [pair.a.accountId, `/broadcasts/${id}`]);
  const resume = async (id: string, scope: 'pending' | 'failed' = 'pending') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    const response = await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id });
    return { status: response.status, body: await response.json() };
  };
  /** Tomorrow at a clock time in India, which has no clock changes. */
  const tomorrow = (clock: string, days = 1) => new Date(`${localDay(new Date(Date.now() + days * 86_400_000), ZONE)}T${clock}:00+05:30`);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'dailylimit' });
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    const add = async (t: TenantPair['a']) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id::text`, [t.accountId, t.users.owner.userId, `daily-${t.accountId}`, `waba-${t.accountId}`, encrypt('test-only-token')]))[0].id as string;
    number = await add(pair.a);
    foreign = await add(pair.b);
    const tpl = async (name: string, columns = '', values = '') => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id${columns})
      VALUES($1,$2,$3,'en','Marketing','APPROVED','Our sale is on',$4${values}) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, name, `waba-${pair.a.accountId}`]))[0].id as string;
    template = await tpl('daily_promo');
    offer = await tpl('daily_offer', ',template_kind,lto', `,'limited_time_offer','{"text":"Sale","has_expiration":true}'`);
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = 0;
    accepted.length = 0;
    answer = accept;
    await q('DELETE FROM campaign_number_days WHERE whatsapp_config_id=$1', [number]);
    await q('DELETE FROM campaign_number_limits WHERE whatsapp_config_id=$1', [number]);
    // Nothing an earlier test sent counts for today.
    await q("UPDATE broadcast_recipients SET sent_at=sent_at - interval '3 days' WHERE account_id=$1 AND sent_at IS NOT NULL", [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).split('/').pop() !== 'messages') throw new Error('unexpected request');
      const { to } = JSON.parse(String(init?.body));
      calls.push(to);
      const response = await answer(to);
      if (response.ok) accepted.push(to);
      return response;
    }));
  });
  afterEach(() => {
    expect(new Set(accepted).size, 'nobody is accepted twice').toBe(accepted.length);
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('switch off and no limit: sends everyone and writes nothing', async () => {
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', '');
    const { id, targets } = await create(3);
    await work(id);
    expect(accepted).toEqual(targets);
    expect(await campaign(id)).toEqual({ status: 'sent', pause_reason: null, waiting_until: null, waiting_reason: null });
    expect(await q('SELECT 1 FROM campaign_number_days WHERE whatsapp_config_id=$1', [number])).toEqual([]);
  });

  it('stops at the limit, waits as "sending" with one job and one alert, never goes on at midnight, and finishes the next day', async () => {
    await limit(2);
    const { id, targets } = await create(3);
    await work(id);
    expect(accepted).toEqual(targets.slice(0, 2));
    const nine = tomorrow('09:00');
    expect(await campaign(id)).toEqual({ status: 'sending', pause_reason: null, waiting_until: nine, waiting_reason: 'daily_limit' });
    expect((await jobs(id)).map((j) => j.run_at)).toEqual([nine]);
    expect((await alerts(id)).map((a) => a.title)).toEqual(['Campaign waits: daily limit reached']);
    // Another job of the campaign (a lock wait, a retry) at midnight waits too, though the new day has room.
    await handleJobAt(id, tomorrow('00:01'));
    expect(calls).toHaveLength(2);
    // The worker was down until the night after: by day only.
    await work(id, tomorrow('03:00', 2));
    expect(calls).toHaveLength(2);
    expect((await jobs(id)).every((j) => j.run_at.getTime() === tomorrow('09:00', 2).getTime())).toBe(true);
    await work(id, tomorrow('09:00', 2));
    expect(accepted).toEqual(targets);
    expect(await campaign(id)).toEqual({ status: 'sent', pause_reason: null, waiting_until: null, waiting_reason: null });
    expect(await taken()).toBe(2);
    expect(await taken(localDay(tomorrow('09:00', 2), ZONE))).toBe(1);
  });
  const handleJobAt = async (id: string, at: Date) => {
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    try {
      await handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId, payload: { broadcastId: id, scope: 'pending' }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
    } finally { vi.useRealTimers(); }
  };

  it('a campaign with a night window waits for the start of its next night, not for midnight inside the running one', async () => {
    await limit(1);
    const { id, targets } = await create(2, { sendWindow: { start: 22 * 60, end: 6 * 60 } });
    await work(id, tomorrow('23:00'));
    expect(accepted).toEqual(targets.slice(0, 1));
    expect((await campaign(id)).waiting_until).toEqual(tomorrow('22:00', 2));
    // Another job of the campaign, after midnight: inside the window and with room on the new day.
    await handleJobAt(id, tomorrow('00:01', 2));
    expect(calls).toHaveLength(1);
    await work(id, tomorrow('22:00', 2));
    expect(accepted).toEqual(targets);
  });

  it('two campaigns with one place left: one message goes out; ten senders at once never pass the limit', async () => {
    await limit(1);
    const one = await create(2), two = await create(2);
    await Promise.all([work(one.id), work(two.id)]);
    expect(accepted).toHaveLength(1);
    expect(await taken()).toBe(1);
    expect([(await campaign(one.id)).waiting_reason, (await campaign(two.id)).waiting_reason]).toEqual(['daily_limit', 'daily_limit']);
    await limit(5);
    const day = localDay(new Date(), ZONE);
    const got = await Promise.all(Array.from({ length: 10 }, () => worker((tx) => takePlace(tx, pair.a.accountId, number, day))));
    expect(got.filter(Boolean)).toHaveLength(4);
    expect(await taken()).toBe(5);
  });

  it('counts what campaigns sent earlier today, and a day of 23 or 25 hours is one day', async () => {
    const before = await create(2);
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', '');
    await work(before.id);
    await limit(3);
    const { id } = await create(2);
    await work(id);
    expect(accepted).toHaveLength(3);
    for (const [day, first, last] of [['2027-03-28', '2027-03-27T23:30:00Z', '2027-03-28T22:30:00Z'], ['2027-10-31', '2027-10-30T22:30:00Z', '2027-10-31T23:30:00Z']]) {
      expect([localDay(new Date(first), 'Europe/London'), localDay(new Date(last), 'Europe/London')]).toEqual([day === '2027-03-28' ? '2027-03-27' : '2027-10-30', '2027-03-28' === day ? '2027-03-28' : day]);
      await worker((tx) => startDay(tx, pair.a.accountId, number, day, 'Europe/London'));
      const got = [];
      for (let i = 0; i < 5; i++) got.push(await worker((tx) => takePlace(tx, pair.a.accountId, number, day)));
      expect(got.filter(Boolean)).toHaveLength(3);
    }
  });

  it('a lower limit counts at once; "Go on now" is refused without room and runs the waiting job after a higher one', async () => {
    await limit(3);
    const { id, targets } = await create(4);
    answer = async () => { await limit(2); return accept(); };
    await work(id);
    expect(accepted).toHaveLength(2);
    expect(await resume(id)).toMatchObject({ status: 409, body: { code: 'daily_limit' } });
    expect((await campaign(id)).waiting_reason).toBe('daily_limit');
    answer = accept;
    await limit(10);
    expect((await resume(id)).status).toBe(202);
    expect(await jobs(id)).toHaveLength(1);
    await work(id, new Date(Date.now() + 1000));
    expect(accepted).toEqual(targets);
    expect((await campaign(id)).status).toBe('sent');
  });

  it('with the switch turned off, a limit and a waiting campaign stay as they are', async () => {
    await limit(1);
    const { id } = await create(3);
    await work(id);
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', '');
    await handleJobAt(id, tomorrow('08:00'));
    expect(accepted).toHaveLength(1);
    await work(id, tomorrow('09:00'));
    expect(accepted).toHaveLength(2);
    expect((await campaign(id)).waiting_until).toEqual(tomorrow('09:00', 2));
  });

  it('checks each person right before their send: opt-out, block, pause, disconnected number', async () => {
    const { id, contacts, targets } = await create(4);
    answer = async (to) => {
      if (to === targets[0]) {
        await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [contacts[1]]);
        await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contacts[2]]);
      }
      return accept();
    };
    await work(id);
    expect(accepted).toEqual([targets[0], targets[3]]);
    expect(await states(id)).toEqual(['sent', 'failed', 'failed', 'sent']);
    expect(await taken(), 'nobody left out takes a place').toBe(2);
    const paused = await create(2);
    answer = async () => { await pauseBroadcast(pair.a.users.owner.context, paused.id); return accept(); };
    await work(paused.id);
    expect(await states(paused.id)).toEqual(['sent', 'pending']);
    const held = await create(2);
    answer = async () => { await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [number]); return accept(); };
    try {
      await work(held.id);
      expect(await states(held.id)).toEqual(['sent', 'pending']);
    } finally {
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [number, encrypt('test-only-token')]);
    }
  });

  it('an unclear send and a refused one keep their places and are never sent again by themselves', async () => {
    await limit(2);
    const { id, targets } = await create(3);
    answer = (to) => { if (to === targets[0]) throw new Error('timeout'); return refuse(131026); };
    await work(id);
    expect(calls).toEqual(targets.slice(0, 2));
    expect(await taken()).toBe(2);
    expect(await states(id)).toEqual(['failed', 'failed', 'pending']);
    answer = accept;
    await work(id, tomorrow('09:00'));
    expect(calls).toEqual(targets);
    expect(await states(id)).toEqual(['failed', 'failed', 'sent']);
  });

  it('a worker lost after taking a place, before the call to Meta: the place stays taken and the person is sent to once', async () => {
    await limit(5);
    const { id, targets } = await create(1);
    const [job] = await jobs(id);
    let checks = 0;
    const lost = () => { if (++checks > 1) throw new Error('Job lease lost'); };
    await expect(handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId, payload: job.payload, attempts: 1, max_attempts: 5, lease_token: randomUUID() }, lost)).rejects.toThrow('lease');
    expect(calls).toEqual([]);
    expect(await taken()).toBe(1);
    await work(id);
    expect(accepted).toEqual(targets);
    expect(await taken()).toBe(2);
  });

  it('"Retry failed" over the limit goes on the next day with only the people it had not tried', async () => {
    const { id, targets } = await create(3);
    answer = () => refuse(131000);
    await work(id);
    expect(await states(id)).toEqual(['failed', 'failed', 'failed']);
    await limit(4);
    expect((await resume(id, 'failed')).status).toBe(202);
    await work(id, new Date(Date.now() + 1000));
    expect(calls).toHaveLength(4);
    const [job, ...more] = await jobs(id);
    expect(more).toEqual([]);
    expect(job.payload).toMatchObject({ scope: 'failed' });
    expect(job.payload.recipientIds).toHaveLength(2);
    answer = accept;
    await work(id, tomorrow('09:00'));
    expect(accepted).toEqual(targets.slice(1));
    expect(await states(id)).toEqual(['failed', 'sent', 'sent']);
    expect((await campaign(id)).status).toBe('sent');
  });

  it.each([
    ['its number was disconnected: the campaign ends, once', () => q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [number]), 'sent', 1],
    ['a member paused it: it stays paused', (id: string) => pauseBroadcast(pair.a.users.owner.context, id), 'paused', 0],
  ] as const)('a "Retry failed" stopped between two people because %s', async (_why, stop, status, ended) => {
    // One at a time, or all are under way when the stop comes.
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '');
    const { id } = await create(3);
    answer = () => refuse(131000);
    await work(id);
    const finished = async () => (await q("SELECT DISTINCT dedupe_key FROM notifications WHERE account_id=$1 AND link=$2 AND dedupe_key LIKE 'campaign-finished:%'", [pair.a.accountId, `/broadcasts/${id}`])).length;
    const before = await finished();
    expect((await resume(id, 'failed')).status).toBe(202);
    answer = async () => { await stop(id); return accept(); };
    try {
      await work(id, new Date(Date.now() + 1000));
    } finally {
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [number, encrypt('test-only-token')]);
    }
    expect(accepted).toHaveLength(1);
    expect([(await campaign(id)).status, await jobs(id), await finished() - before]).toEqual([status, [], ended]);
  });

  it('a "Retry failed" stopped because its send window closed goes on when it opens, and only then ends the campaign', async () => {
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '');
    const { id, targets } = await create(3);
    answer = () => refuse(131000);
    await work(id);
    expect((await resume(id, 'failed')).status).toBe(202);
    const now = new Date(), minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    answer = async () => {
      await q("UPDATE broadcasts SET send_window_start=$2, send_window_end=$3, send_window_time_zone='UTC' WHERE id=$1", [id, (minute + 120) % 1440, (minute + 180) % 1440]);
      return accept();
    };
    await work(id, new Date(Date.now() + 1000));
    const [job, ...more] = await jobs(id);
    expect([accepted.length, more, (await campaign(id)).status, await alerts(id)]).toEqual([1, [], 'sending', [expect.objectContaining({ dedupe_key: `campaign-finished:${id}:failed` })]]);
    expect(job.payload).toEqual({ broadcastId: id, scope: 'failed' });
    answer = accept;
    await work(id, new Date(job.run_at.getTime() + 60_000));
    expect(accepted).toEqual(targets);
    expect([(await campaign(id)).status, await jobs(id), (await alerts(id)).map((a) => a.dedupe_key).sort()])
      .toEqual(['sent', [], [`campaign-finished:${id}:failed`, `campaign-finished:${id}:sent`]]);
  });

  it.each([['before its first pass', 3], ['while it waited for its send window', 3], ['while it waited for Meta\'s rate limit', 2]] as const)(
    'a "Retry failed" paused %s goes on after Resume, once per person', async (when, tried) => {
      vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '');
      const { id, targets } = await create(3);
      answer = () => refuse(131000);
      await work(id);
      // Meta took the first person's message, and reported later that it failed.
      const failedLater = () => q("UPDATE broadcast_recipients SET whatsapp_message_id=$2 WHERE id=(SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at LIMIT 1)", [id, `wamid.${randomUUID()}`]);
      if (tried === 3) {
        await failedLater();
        // It can be paused before the retry's first pass only while it sends to others.
        await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
      }
      const now = new Date(), minute = now.getUTCHours() * 60 + now.getUTCMinutes();
      if (when.includes('window'))
        await q("UPDATE broadcasts SET send_window_start=$2, send_window_end=$3, send_window_time_zone='UTC' WHERE id=$1", [id, (minute + 120) % 1440, (minute + 180) % 1440]);
      expect((await resume(id, 'failed')).status).toBe(202);
      let at = new Date(Date.now() + 1000);
      if (when !== 'before its first pass') {
        answer = () => refuse(130429);
        await work(id, at);
        // While it waits: this request has prepared its new sends already, so this one is not its to send again.
        if (tried === 2) await failedLater();
        const [job] = await jobs(id);
        expect(job.payload).not.toHaveProperty('recipientIds');
        at = new Date(job.run_at.getTime() + 60_000);
      }
      answer = accept;
      expect(await pauseBroadcast(pair.a.users.owner.context, id)).toBe(true);
      expect(await work(id, at)).toBe(1);
      expect([accepted, (await campaign(id)).status]).toEqual([[], 'paused']);
      // Nobody is pending, so the route itself has nothing to resume.
      expect((await resume(id)).status).toBe(202);
      await work(id, at);
      expect(accepted).toEqual(targets.slice(3 - tried));
      expect([(await campaign(id)).status, await jobs(id), (await alerts(id)).map((a) => a.dedupe_key).sort()])
        .toEqual(['sent', [], [`campaign-finished:${id}:failed`, `campaign-finished:${id}:sent`]]);
      // Resumed once more, it sends nothing again.
      await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
      await pauseBroadcast(pair.a.users.owner.context, id);
      await resume(id);
      await work(id, at);
      expect(accepted).toHaveLength(tried);
    });

  it('cancelled while waiting: everyone left is cancelled, the job is removed and nothing goes out', async () => {
    await limit(1);
    const { id } = await create(3);
    await work(id);
    await cancelRemainingBroadcast(pair.a.users.owner.context, id);
    expect(await states(id)).toEqual(['sent', 'cancelled', 'cancelled']);
    expect(await work(id, tomorrow('09:00'))).toBe(0);
    await handleJobAt(id, tomorrow('09:00'));
    expect(accepted).toHaveLength(1);
  });

  it('paused while waiting: the wait does not end the pause; Resume goes on', async () => {
    await limit(1);
    const { id } = await create(2);
    await work(id);
    await pauseBroadcast(pair.a.users.owner.context, id);
    await work(id, tomorrow('09:00'));
    expect(await campaign(id)).toMatchObject({ status: 'paused' });
    expect(accepted).toHaveLength(1);
    await unpauseBroadcast(pair.a.users.owner.context, id);
    expect((await campaign(id)).waiting_until).toBeNull();
  });

  it('"Go on now" with no job left queues a pass instead of promising the next day; two people pressing at once make one job', async () => {
    await limit(1);
    const { id, targets } = await create(3);
    await work(id);
    // The waiting job runs while the number is disconnected and ends.
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [number]);
    try { await work(id, tomorrow('09:00')); } finally {
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [number, encrypt('test-only-token')]);
    }
    expect(await jobs(id)).toEqual([]);
    expect((await campaign(id)).waiting_until).not.toBeNull();
    // Its time has passed, and no place is left today either.
    await q("UPDATE broadcasts SET waiting_until=now()-interval '1 minute' WHERE id=$1", [id]);
    const pressed = await Promise.all([resume(id), resume(id)]);
    expect(pressed.map((r) => r.status)).toEqual([202, 202]);
    expect(await jobs(id)).toHaveLength(1);
    await work(id, new Date(Date.now() + 1000));
    expect(accepted).toHaveLength(1);
    expect((await jobs(id)).map((j) => j.run_at)).toEqual([(await campaign(id)).waiting_until]);
    // Now its job exists: the refusal is true again, and with more room two presses run that one job.
    expect((await resume(id)).body.code).toBe('daily_limit');
    await limit(5);
    expect((await Promise.all([resume(id), resume(id)])).map((r) => r.status)).toEqual([202, 202]);
    expect(await jobs(id)).toHaveLength(1);
    await work(id, new Date(Date.now() + 1000));
    expect(accepted).toEqual(targets);
  });

  it('an API campaign that waits can be cancelled, one that does not wait cannot; a later or simultaneous batch is never left waiting', async () => {
    const { accountId, users: { owner, agent } } = pair.a;
    const { POST } = await import('@/app/api/broadcasts/[id]/cancel-remaining/route');
    const cancel = async (id: string) => (await callRoute(POST, await signedRequest(agent, 'POST', `/api/broadcasts/${id}/cancel-remaining`, {}), { id })).status;
    const batch = (id: string) => addApiCampaignRecipients(createAdminClient({ accountId, role: 'owner' }), accountId, owner.userId, id,
      [{ to: `+919${seed}${String(phones++).padStart(3, '0')}` }]);
    const waiting = async () => {
      await limit(null);
      const { id } = await create(2);
      await q("UPDATE broadcasts SET kind='api', status='sending' WHERE id=$1", [id]);
      expect(await cancel(id)).toBe(409);
      await limit(1);
      await work(id);
      expect((await campaign(id)).waiting_reason).toBe('daily_limit');
      return id;
    };
    const one = await waiting();
    expect(await cancel(one)).toBe(200);
    expect((await states(one)).filter((s) => s === 'pending')).toEqual([]);
    expect(await jobs(one)).toEqual([]);
    await expect(batch(one)).rejects.toMatchObject({ status: 409, code: 'conflict' });
    // Cancelled after the batch looked, before it stored anyone.
    const two = await waiting();
    const before = (await states(two)).length;
    let late: Promise<unknown> = Promise.resolve();
    await worker(async (tx) => {
      await tx.$executeRaw`UPDATE broadcasts SET status='cancelled' WHERE id=${two}::uuid`;
      late = batch(two).then(() => 'stored', (error) => error);
      await new Promise((done) => setTimeout(done, 1500));
    });
    expect(await late).toMatchObject({ status: 409, code: 'conflict' });
    expect(await states(two)).toHaveLength(before);
    // The batch first: its person is cancelled with the rest.
    const three = await waiting();
    await Promise.allSettled([batch(three), cancel(three)]);
    expect((await campaign(three)).status).toBe('cancelled');
    expect((await states(three)).filter((s) => s === 'pending')).toEqual([]);
    const sent = calls.length;
    await work(three, new Date(Date.now() + 1000));
    expect(calls).toHaveLength(sent);
    expect(await jobs(three)).toEqual([]);
    expect((await campaign(three)).status).toBe('cancelled');
  });

  it('the gate and the day start search their indexes with the rights of the worker', async () => {
    const { id } = await create(1);
    await work(id);
    const [person] = await q('SELECT id::text FROM broadcast_recipients WHERE broadcast_id=$1', [id]);
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,sent_at) SELECT $1,$2,'sent',now() - interval '30 days' FROM generate_series(1,20000)`, [pair.a.accountId, id]);
    await q('ANALYZE broadcast_recipients');
    const plans: string[] = [];
    await worker(async (tx) => {
      const [who] = await tx.$queryRaw<{ bypass: boolean }[]>`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname=current_user`;
      expect(who.bypass, 'not the owner').toBe(false);
      const explain = async (strings: TemplateStringsArray, values: unknown[]) =>
        plans.push(JSON.stringify(await tx.$queryRaw(Prisma.sql([`EXPLAIN (FORMAT JSON) ${strings[0]}`, ...strings.slice(1)], ...values))));
      const explaining = {
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { await explain(strings, values); return tx.$queryRaw(strings, ...values); },
        $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { await explain(strings, values); return tx.$executeRaw(strings, ...values); },
      } as unknown as TenantTransaction;
      await readGate(explaining, pair.a.accountId, person.id, number);
      // A day no run can be on: today's line is there already, and then nothing is counted.
      await startDay(explaining, pair.a.accountId, number, '2099-01-01', ZONE);
    });
    await q('DELETE FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id IS NULL', [id]);
    expect(plans).toHaveLength(3);
    for (const plan of plans) expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"broadcast_recipients"/);
    expect(plans[2]).toMatch(/"Index Cond":"[^"]*sent_at >=/);
  });

  it('settings: admins only, own numbers only, no write for the worker, and 404 while off without a limit', async () => {
    const { GET, PUT } = await import('@/app/api/broadcasts/daily-limit/route');
    const put = async (user: 'owner' | 'agent', body: unknown) => callRoute(PUT, await signedRequest(pair.a.users[user], 'PUT', '/api/broadcasts/daily-limit', body), {});
    const get = async () => callRoute(GET as never, await signedRequest(pair.a.users.agent, 'GET', '/api/broadcasts/daily-limit'), {});
    expect((await put('agent', { whatsappConfigId: number, perDay: 5 })).status).toBe(403);
    expect((await put('owner', { whatsappConfigId: foreign, perDay: 5 })).status).toBe(404);
    expect((await put('owner', { whatsappConfigId: number, perDay: 0 })).status).toBe(400);
    const saved = await put('owner', { whatsappConfigId: number, perDay: 5 });
    expect(await saved.json()).toMatchObject({ numbers: [{ id: number, per_day: 5, used_today: 0 }] });
    await expect(worker((tx) => tx.$executeRaw`UPDATE campaign_number_limits SET per_day=9 WHERE whatsapp_config_id=${number}::uuid`)).rejects.toThrow();
    await expect(withTenant(pair.a.users.owner.context, (tx) => tx.$executeRaw`UPDATE campaign_number_days SET taken=0`)).rejects.toThrow();
    expect(await withTenant(pair.b.users.owner.context, (tx) => tx.$queryRaw`SELECT 1 FROM campaign_number_limits`)).toEqual([]);
    // A member who may not work on this number does not get its limit.
    await q("UPDATE whatsapp_config SET display_phone_number='919000000001' WHERE id=$1", [number]);
    expect((await (await get()).json()).numbers[0].phone).toBe('919000000001');
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [pair.a.accountId, pair.a.users.agent.userId]);
    try {
      expect((await (await get()).json()).numbers).toEqual([]);
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [pair.a.accountId]);
    }
    vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', '');
    expect((await get()).status).toBe(200);
    expect((await put('owner', { whatsappConfigId: number, perDay: null })).status).toBe(200);
    expect((await get()).status).toBe(404);
    expect((await put('owner', { whatsappConfigId: number, perDay: 5 })).status).toBe(404);
  });

  it('refuses a campaign of more than 30 days', async () => {
    await limit(1);
    await create(30);
    await expect(create(31)).rejects.toThrow(/about 31 days/);
  });

  it('an offer that ends before the last day is refused; one that ends while the campaign waits pauses it and Resume says why', async () => {
    await limit(1);
    const until = (at: Date) => ({ templateId: offer, sendExtras: { offerExpirationTimeMs: at.getTime() } });
    await expect(create(3, until(tomorrow('08:00', 2)))).rejects.toThrow(/offer ends before the last day/);
    const { id } = await create(2, until(tomorrow('10:00')));
    await work(id);
    expect(accepted).toHaveLength(1);
    await work(id, tomorrow('10:30'));
    expect(accepted).toHaveLength(1);
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'offer_ended', waiting_until: null });
    expect(await states(id)).toEqual(['sent', 'pending']);
    expect(await resume(id)).toMatchObject({ status: 409, body: { code: 'offer_ended' } });
  });

  it("a new month asks the plan again: with room it goes on, without room it pauses, and two old campaigns cannot share the same room", async () => {
    const plan = "dailylimit";
    const room = async (n: number) => {
      const used = await worker((tx) => outboundMessagesCommitted(tx, pair.a.accountId));
      await q('UPDATE plans SET limits=$2 WHERE id=$1', [plan, { messages_monthly: used + n }]);
    };
    const lastMonth = async (id: string) => {
      await q("UPDATE broadcasts SET created_at=now() - interval '40 days' WHERE id=$1", [id]);
      await q("UPDATE broadcast_recipients SET created_at=created_at - interval '40 days' WHERE broadcast_id=$1", [id]);
    };
    const one = await create(3), two = await create(3), three = await create(2), four = await create(2);
    for (const { id } of [one, two, three, four]) await lastMonth(id);
    await q(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Daily','{"broadcasts":true}','{}')`, [plan]);
    await q('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [pair.a.accountId, plan]);
    try {
      await room(4);
      // The first one has room and waits half sent: its other people keep their room.
      await limit(1);
      await work(one.id);
      expect(await campaign(one.id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
      await limit(null);
      await work(two.id);
      expect(await campaign(two.id)).toMatchObject({ status: 'paused', pause_reason: 'plan_limit' });
      expect(await states(two.id)).toEqual(['pending', 'pending', 'pending']);
      expect(accepted).toEqual(one.targets.slice(0, 1));
      expect((await resume(two.id)).status).toBe(402);
      expect((await campaign(two.id)).status).toBe('paused');
      expect((await alerts(two.id)).map((a) => a.title)).toEqual(['Campaign paused: monthly plan limit']);
      // An upgrade makes room.
      await room(3);
      expect((await resume(two.id)).status).toBe(202);
      await work(two.id, new Date(Date.now() + 1000));
      expect(await states(two.id)).toEqual(['sent', 'sent', 'sent']);
      // A new month and an API batch at once: both take the campaign first, so neither waits for the other's lock.
      await room(50);
      let asked: Promise<unknown> = Promise.resolve();
      await worker(async (tx) => {
        await tx.$queryRaw`SELECT id FROM broadcasts WHERE id=${three.id}::uuid FOR UPDATE`;
        asked = worker((other) => requireRoomInNewMonth(other, pair.a.accountId, three.id)).then(() => 'room', (error) => error);
        await new Promise((done) => setTimeout(done, 1000));
        await requireCampaignSendRoom(tx, pair.a.accountId, 1);
      });
      expect(await asked).toBe('room');
      await q('UPDATE broadcasts SET plan_month=NULL WHERE id=$1', [three.id]);
      // Only failed people are left: Resume counts nobody, and "Retry failed" is still asked.
      await q("UPDATE broadcast_recipients SET status='failed' WHERE broadcast_id=$1", [four.id]);
      await q("UPDATE broadcasts SET status='paused', pause_reason='plan_limit' WHERE id=$1", [four.id]);
      await room(0);
      expect((await resume(four.id)).status).toBe(202);
      await work(four.id, new Date(Date.now() + 1000));
      const sentBefore = calls.length;
      expect((await resume(four.id, 'failed')).status).toBe(202);
      await work(four.id, new Date(Date.now() + 1000));
      expect(calls).toHaveLength(sentBefore);
      expect(await campaign(four.id)).toMatchObject({ status: 'paused', pause_reason: 'plan_limit' });
      // Switch off and no limit: as before, the new month is not asked.
      vi.stubEnv('CAMPAIGN_DAILY_LIMIT_ENABLED', '');
      await room(0);
      await work(three.id);
      expect(await states(three.id)).toEqual(['sent', 'sent']);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [pair.a.accountId]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });
});
