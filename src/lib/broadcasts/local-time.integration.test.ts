// Backlog 92 on PostgreSQL, through the real roles, row-level security, worker job, queue rows and routes: each person gets the
// campaign at a time of day where they are. Only the call to Meta and the clock are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { Prisma } from '@prisma/client';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { campaignReach, createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { bestHoursOf, dueSql, nextTimeSql, withoutTimeSql } from './local-time';
import { cancelRemainingBroadcast, pauseBroadcast } from './pause';
import { rescheduleBroadcast, startScheduledNow } from './schedule';

const seed = String(Date.now()).slice(-5);
let phones = 0;
const digits = () => `${seed}${String(phones++).padStart(3, '0')}`;
/** People by country: 8 digits of their own after the country's part. */
const IN = () => `+9198${digits()}`, GB = () => `+4477${digits()}`, EG = () => `+2010${digits()}`, NP = () => `+97798${digits()}`, US = () => `+1212${digits().slice(1)}`;
const TEN = { mode: 'local' as const, start: 600, latest: 1200 };
const iso = (at: Date | null | undefined) => at?.toISOString().replace(':00.000Z', 'Z');

describe.skipIf(!fixtureDatabaseUrls())('A time where each person is, on PostgreSQL (backlog 92)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let number = '', template = '', utility = '', offer = '', picture = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** Everyone Meta was asked to send to, and everyone it accepted with the time, in order. */
  const calls: string[] = [], accepted: { to: string; at: string }[] = [];
  /** The header file of every request. */
  const headers: (string | undefined)[] = [];
  let answer: (to: string) => Response | Promise<Response>;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const refuse = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) no`, code } }, { status });
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: pair.a.accountId, role: 'owner' }, work, getWorkerPrisma());

  const people = async (numbers: string[], tenant = pair.a) => {
    const { accountId, users: { owner } } = tenant;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]);
    const contacts: string[] = [];
    for (const phone of numbers) {
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text', [accountId, owner.userId, phone, phone]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
      contacts.push(id);
    }
    return { tag, contacts };
  };
  /** A campaign made at `made`; every moment in these tests is the test's own. */
  const create = async (numbers: string[], made: string, over: Record<string, unknown> = {}) => {
    const { tag, contacts } = await people(numbers);
    const { id } = await createCampaign(pair.a.users.owner.context, { name: `Local ${randomUUID()}`, templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {},
      whatsappConfigId: number, sendTime: TEN, ...over } as Parameters<typeof createCampaign>[1]);
    await q('UPDATE broadcasts SET created_at=$2 WHERE id=$1', [id, made]);
    await q("UPDATE jobs SET run_at=$2 WHERE type='broadcast.dispatch' AND payload->>'broadcastId'=$1", [id, made]);
    return { id: id as string, targets: numbers.map((n) => n.slice(1)), contacts };
  };
  const at = async <T>(moment: string | Date, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(moment) });
    try { return await work(); } finally { vi.useRealTimers(); }
  };
  /** Runs the campaign's jobs that are due at a moment, as the queue would. */
  const work = (id: string, moment: string | Date) => at(moment, async () => {
    const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2
      RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, new Date(moment)]);
    for (const job of due) await handleJob({ ...job, lease_token: randomUUID() });
    return due.length;
  });
  /** Runs every job at its own time until nothing is left before `end`: the campaign by itself. */
  const untilEnd = async (id: string, end: string) => {
    for (let i = 0; i < 40; i++) {
      const [next] = await jobs(id);
      if (!next || next.run_at > new Date(end)) return;
      await work(id, next.run_at);
    }
    throw new Error('It never comes to rest');
  };
  const pass = (id: string, moment: string, payload: Record<string, unknown> = {}, lease?: () => void) => at(moment, () =>
    handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId, payload: { broadcastId: id, scope: 'pending', ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() }, lease));
  const jobs = (id: string) => q("SELECT run_at, payload FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at", [id]);
  const campaign = async (id: string) => (await q('SELECT status, pause_reason, waiting_until, waiting_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const times = async (id: string): Promise<Record<string, string | undefined>> => Object.fromEntries((await q(`SELECT ltrim(c.phone,'+') AS phone, r.send_after FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1`, [id])).map((r) => [r.phone, iso(r.send_after)]));
  const state = async (contact: string) => (await q('SELECT status FROM broadcast_recipients WHERE contact_id=$1', [contact]))[0].status;
  const connected = (on: boolean) => q('UPDATE whatsapp_config SET status=$2, access_token=$3 WHERE id=$1', [number, on ? 'connected' : 'disconnected', on ? encrypt('test-only-token') : '']);
  const zone = (name: string) => q('INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone', [pair.a.accountId, name]);
  const limit = (perDay: number | null) => q(`INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,$3)
    ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET per_day=EXCLUDED.per_day`, [pair.a.accountId, number, perDay]);
  const quiet = (start: number, end: number) => q(`INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end) VALUES($1,true,$2,$3)
    ON CONFLICT (account_id) DO UPDATE SET quiet_hours_enabled=true, quiet_start=EXCLUDED.quiet_start, quiet_end=EXCLUDED.quiet_end`, [pair.a.accountId, start, end]);
  const resume = async (id: string, scope: 'pending' | 'failed') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    return (await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id })).status;
  };
  /** Their messages at these moments, in one chat. */
  const wrote = async (tenant: TenantPair['a'], contact: string, moments: string[]) => {
    const [{ id }] = await q(`INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id::text`, [tenant.accountId, tenant.users.owner.userId, contact]);
    for (const moment of moments) await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)`, [tenant.accountId, id, moment]);
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'localtime' });
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    number = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, `local-${pair.a.accountId}`, `waba-${pair.a.accountId}`, encrypt('test-only-token')]))[0].id;
    const tpl = async (name: string, category: string, columns = '', values = '') => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id${columns})
      VALUES($1,$2,$3,'en',$5,'APPROVED','Our sale is on',$4${values}) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, name, `waba-${pair.a.accountId}`, category]))[0].id as string;
    template = await tpl('local_promo', 'Marketing');
    utility = await tpl('local_utility', 'Utility');
    picture = await tpl('local_picture', 'Marketing', ',header_type,header_media_url', `,'image','https://files.example/template.png'`);
    offer = await tpl('local_offer', 'Marketing', ',template_kind,lto', `,'limited_time_offer','{"text":"Sale","has_expiration":true}'`);
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = 0;
    headers.length = 0;
    accepted.length = 0;
    answer = accept;
    await zone('Asia/Kolkata');
    await q('DELETE FROM campaign_number_days WHERE whatsapp_config_id=$1', [number]);
    await q('DELETE FROM campaign_number_limits WHERE whatsapp_config_id=$1', [number]);
    await q('DELETE FROM send_guard_settings WHERE account_id=$1', [pair.a.accountId]);
    // Nothing an earlier test sent counts for a day of the daily limit.
    await q("UPDATE broadcast_recipients SET sent_at=sent_at - interval '400 days' WHERE account_id=$1 AND sent_at IS NOT NULL", [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).split('/').pop() !== 'messages') throw new Error('unexpected request');
      const { to, template: sent } = JSON.parse(String(init?.body));
      calls.push(to);
      headers.push(sent?.components?.find((c: { type: string }) => c.type === 'header')?.parameters[0].image.link);
      const moment = iso(new Date())!;
      const response = await answer(to);
      if (response.ok) accepted.push({ to, at: moment });
      return response;
    }));
  });
  afterEach(() => {
    expect(new Set(accepted.map((a) => a.to)).size, 'nobody gets it twice').toBe(accepted.length);
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('Kathmandu, Kolkata, Cairo and London each get it at 10:00 there, an unknown zone at 10:00 of the workspace, in between it waits', async () => {
    const numbers = [GB(), US(), IN(), EG(), NP()];
    const [gb, us, india, eg, np] = numbers.map((n) => n.slice(1));
    const { id } = await create(numbers, '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    expect(calls).toEqual([]);
    expect(await campaign(id)).toEqual({ status: 'sending', pause_reason: null, waiting_until: new Date('2027-06-01T04:15:00Z'), waiting_reason: 'local_time' });
    expect(await jobs(id)).toHaveLength(1);
    await untilEnd(id, '2027-06-03T00:00:00Z');
    expect(Object.fromEntries(accepted.map((a) => [a.to, a.at.slice(0, 16)]))).toEqual({
      [np]: '2027-06-01T04:15', [india]: '2027-06-01T04:30', [us]: '2027-06-01T04:30', [eg]: '2027-06-01T07:00', [gb]: '2027-06-01T09:00' });
    expect(await campaign(id)).toEqual({ status: 'sent', pause_reason: null, waiting_until: null, waiting_reason: null });
    expect(await jobs(id)).toEqual([]);
  });

  it('whose time is already over that day gets it the next day; a workspace day further west still starts with the people in the east', async () => {
    const one = [IN(), GB()], { id } = await create(one, '2027-06-01T06:00:00Z');
    await work(id, '2027-06-01T06:00:00Z');
    expect(await times(id)).toEqual({ [one[0].slice(1)]: '2027-06-02T04:30Z', [one[1].slice(1)]: '2027-06-01T09:00Z' });
    // 22:00 on 31 May in New York is 1 June in India: their time of 31 May is over, so 1 June.
    await zone('America/New_York');
    const two = [IN(), US()], west = await create(two, '2027-06-01T02:00:00Z');
    await work(west.id, '2027-06-01T02:00:00Z');
    expect(await times(west.id)).toEqual({ [two[0].slice(1)]: '2027-06-01T04:30Z', [two[1].slice(1)]: '2027-06-01T14:00Z' });
  });

  it('10:00 in Tokyo is 06:30 of the workspace: it goes out then, the hours a campaign otherwise goes on in do not apply', async () => {
    const { id, targets } = await create([`+8190${digits()}`], '2027-06-01T00:00:00Z');
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toEqual([{ to: targets[0], at: expect.stringMatching(/^2027-06-01T01:00/) }]);
  });

  it('both clock changes: the same time on the clock in London and Cairo, one message in the skipped and in the repeated hour', async () => {
    const numbers = [GB(), EG()], [gb, eg] = numbers.map((n) => n.slice(1));
    for (const [made, london, cairo] of [
      ['2027-03-27T00:00:00Z', '2027-03-27T10:00Z', '2027-03-27T08:00Z'], ['2027-03-28T00:00:00Z', '2027-03-28T09:00Z', '2027-03-28T08:00Z'],
      ['2027-04-29T00:00:00Z', '2027-04-29T09:00Z', '2027-04-29T08:00Z'], ['2027-04-30T00:00:00Z', '2027-04-30T09:00Z', '2027-04-30T07:00Z'],
      ['2027-10-31T00:00:00Z', '2027-10-31T10:00Z', '2027-10-31T08:00Z']]) {
      const { id } = await create([GB(), EG()], made);
      await work(id, made);
      expect(Object.values(await times(id)).sort(), made).toEqual([london, cairo].sort());
    }
    // 01:30 does not exist in London on 28 March and comes twice on 31 October.
    for (const made of ['2027-03-27T20:00:00Z', '2027-10-30T20:00:00Z']) {
      const { id } = await create([GB()], made, { sendTime: { mode: 'local', start: 90, latest: 1200 } });
      await untilEnd(id, new Date(Date.parse(made) + 86_400_000).toISOString());
      expect((await campaign(id)).status).toBe('sent');
    }
    expect(accepted.map((a) => a.at)).toEqual(['2027-03-28T01:30Z', expect.stringMatching(/^2027-10-31T0[01]:30Z$/)]);
    expect([gb, eg]).toHaveLength(2);
  });

  it('a worker that was down, or a person reached after their latest hour, waits for the next day at the same local time', async () => {
    const { id, targets } = await create([GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    // 20:00 in London: not at or after the latest time.
    await work(id, '2027-06-01T19:00:00Z');
    expect(calls).toEqual([]);
    expect(await times(id)).toEqual({ [targets[0]]: '2027-06-02T09:00Z' });
    // 19:59 of the next day is still in time.
    await work(id, '2027-06-02T18:59:00Z');
    expect(accepted).toEqual([{ to: targets[0], at: '2027-06-02T18:59Z' }]);
    // The latest hour comes between two sends of one pass: the check before each send stops the second.
    const two = await create([GB(), GB()], '2027-06-03T00:00:00Z');
    await work(two.id, '2027-06-03T00:00:00Z');
    answer = () => { vi.setSystemTime(new Date('2027-06-03T19:00:01Z')); return accept(); };
    await work(two.id, '2027-06-03T18:59:59Z');
    expect(accepted).toHaveLength(2);
    expect(Object.values(await times(two.id))).toContain('2027-06-04T09:00Z');
    expect((await campaign(two.id)).waiting_until).toEqual(new Date('2027-06-04T09:00:00Z'));
  });

  it('switch turned off: a waiting campaign keeps its times, a new one is refused, one without times is as before', async () => {
    const { id, targets } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', '');
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted.map((a) => a.at.slice(11, 16))).toEqual(['04:30', '09:00']);
    await expect(create([IN()], '2027-06-01T00:00:00Z')).rejects.toThrow(/not available/);
    const plain = await create([IN(), GB()], '2027-06-01T00:00:00Z', { sendTime: undefined });
    await work(plain.id, '2027-06-01T00:00:00Z');
    expect(accepted.slice(2).map((a) => a.to).sort()).toEqual([...plain.targets].sort());
    expect(Object.values(await times(plain.id))).toEqual([undefined, undefined]);
    expect(targets).toHaveLength(2);
  });

  it('two workers on one campaign at once: one message per person and one job left', async () => {
    const { id } = await create([IN(), IN(), IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    await at('2027-06-01T04:30:30Z', () => Promise.all([1, 2].map(() => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
      payload: { broadcastId: id, scope: 'pending' }, attempts: 1, max_attempts: 5, lease_token: randomUUID() }))));
    expect(accepted).toHaveLength(3);
    // The one that was locked out may still have its own job; both lead to the same people.
    await work(id, '2027-06-01T04:31:30Z');
    expect(await jobs(id)).toHaveLength(1);
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toHaveLength(4);
    expect((await campaign(id)).status).toBe('sent');
  });

  it('a worker lost before, during and after the call to Meta: one message at most, and everybody else still gets theirs', async () => {
    const { id, contacts } = await create([IN(), IN(), IN()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    const morning = '2027-06-01T04:30:30Z';
    // Before: the lease is gone at the first person's check.
    let checks = 0;
    await expect(pass(id, morning, {}, () => { if (++checks > 2) throw new Error('Job lease lost'); })).rejects.toThrow('lease');
    expect(calls).toEqual([]);
    // During: no answer. After: accepted, then the worker is lost before it goes on.
    answer = () => { throw new Error('timeout'); };
    let lost = false;
    await pass(id, morning, {}, () => { if (lost) throw new Error('Job lease lost'); if (calls.length === 1) answer = () => { lost = true; return accept(); }; }).catch(() => undefined);
    answer = accept;
    const during = calls[0];
    await untilEnd(id, '2027-06-04T00:00:00Z');
    expect(calls.filter((to) => to === during), 'an unclear send is never repeated').toHaveLength(1);
    expect(accepted).toHaveLength(2);
    expect(new Set(calls).size).toBe(3);
    expect(calls).toHaveLength(3);
    expect((await Promise.all(contacts.map(state))).sort()).toEqual(['failed', 'sent', 'sent']);
  });

  it('opted out by STOP, and blocked, one moment before the send: neither gets it', async () => {
    const { id, contacts } = await create([IN(), IN(), IN(), IN()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    const order = (await q(`SELECT ltrim(c.phone,'+') AS phone, c.id::text FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY r.send_after, r.id`, [id])) as { phone: string; id: string }[];
    answer = async (to) => {
      if (to === order[0].phone) {
        await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [order[1].id]);
        await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [order[2].id]);
      }
      return accept();
    };
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(calls).toEqual([order[0].phone, order[3].phone]);
    expect(contacts).toHaveLength(4);
    expect((await campaign(id)).status).toBe('sent');
  });

  it('paused while waiting: nothing goes out until Resume, then at the next time; cancelled while waiting: nobody, and no job is left', async () => {
    const { id, targets } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    await pauseBroadcast(pair.a.users.owner.context, id);
    await work(id, '2027-06-01T04:30:30Z');
    expect(await campaign(id)).toMatchObject({ status: 'paused' });
    expect(calls).toEqual([]);
    expect(await resume(id, 'pending')).toBe(202);
    await q("UPDATE jobs SET run_at='2027-06-01T16:00:00Z' WHERE status='pending' AND payload->>'broadcastId'=$1", [id]);
    // 21:30 in India: over. 17:00 in London: in time.
    await untilEnd(id, '2027-06-03T00:00:00Z');
    expect(accepted).toEqual([{ to: targets[1], at: '2027-06-01T16:00Z' }, { to: targets[0], at: expect.stringMatching(/^2027-06-02T04:30/) }]);
    const gone = await create([IN(), IN()], '2027-06-01T00:00:00Z');
    await work(gone.id, '2027-06-01T00:00:00Z');
    await cancelRemainingBroadcast(pair.a.users.owner.context, gone.id);
    expect(await jobs(gone.id)).toEqual([]);
    await pass(gone.id, '2027-06-01T04:30:30Z');
    expect(accepted).toHaveLength(2);
    expect((await campaign(gone.id)).status).toBe('cancelled');
  });

  it('Resume while it waits for a time sends nobody early and leaves one job with the header file it had', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z');
    await q(`UPDATE jobs SET payload=payload || '{"headerMediaUrl":"https://example.test/a.png"}' WHERE payload->>'broadcastId'=$1`, [id]);
    await work(id, '2027-06-01T00:00:00Z');
    await q("UPDATE broadcasts SET waiting_until=now() + interval '1 day' WHERE id=$1", [id]);
    expect(await resume(id, 'pending')).toBe(202);
    await at('2027-06-01T01:00:00Z', async () => { await work(id, '2027-06-01T01:00:00Z'); });
    expect(calls).toEqual([]);
    expect((await jobs(id)).map((j) => [iso(j.run_at), j.payload.headerMediaUrl])).toEqual([['2027-06-01T04:30Z', 'https://example.test/a.png']]);
  });

  it('"Retry failed" at night waits for the person\'s next morning; the others keep their own time', async () => {
    const { id, targets } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    answer = () => refuse(131000);
    await work(id, '2027-06-01T04:30:30Z');
    answer = accept;
    expect(calls).toEqual([targets[0]]);
    expect(await resume(id, 'failed')).toBe(202);
    await q("UPDATE jobs SET run_at='2027-06-01T07:00:00Z' WHERE status='pending' AND payload->>'scope'='failed' AND payload->>'broadcastId'=$1", [id]);
    await pass(id, '2027-06-01T21:00:00Z', { scope: 'failed' });
    expect(calls).toHaveLength(1);
    await untilEnd(id, '2027-06-02T12:00:00Z');
    expect(accepted.map((a) => a.to).sort()).toEqual([...targets].sort());
    expect((await campaign(id)).status).toBe('sent');
  });

  it("the number's daily limit and a time per person: the rest goes on the next day at their time, not at 09:00 of the workspace", async () => {
    await limit(2);
    const { id } = await create([IN(), IN(), IN()], '2027-06-01T00:00:00Z');
    await untilEnd(id, '2027-06-01T12:00:00Z');
    expect(accepted).toHaveLength(2);
    expect(await campaign(id)).toEqual({ status: 'sending', pause_reason: null, waiting_until: new Date('2027-06-02T04:30:00Z'), waiting_reason: 'daily_limit' });
    expect(await jobs(id)).toHaveLength(1);
    await untilEnd(id, '2027-06-03T00:00:00Z');
    expect(accepted.map((a) => a.at.slice(0, 16))).toEqual(['2027-06-01T04:30', '2027-06-01T04:30', '2027-06-02T04:30']);
    expect((await campaign(id)).status).toBe('sent');
    // At the first moment of the workspace's new day it is 19:30 in London, still before their latest hour.
    const west = await create([GB(), GB(), GB()], '2027-06-05T00:00:00Z');
    await untilEnd(west.id, '2027-06-05T12:00:00Z');
    expect((await campaign(west.id)).waiting_until).toEqual(new Date('2027-06-05T18:30:00Z'));
    await untilEnd(west.id, '2027-06-06T00:00:00Z');
    expect(accepted).toHaveLength(6);
  });

  it('quiet hours: a person whose time falls into them gets it when they end; hours that leave no time are refused', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await quiet(1260, 660);
    const { id, targets } = await create([GB()], '2027-06-01T00:00:00Z');
    await untilEnd(id, '2027-06-01T09:30:00Z');
    expect(calls).toEqual([]);
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toEqual([{ to: targets[0], at: expect.stringMatching(/^2027-06-01T10:00/) }]);
    await quiet(540, 1200);
    await expect(create([GB()], '2027-06-01T00:00:00Z')).rejects.toThrow(/quiet hours leave no time/);
    // Quiet hours hold marketing templates only.
    await create([GB()], '2027-06-01T00:00:00Z', { templateId: utility });
  });

  it('best time: the hour a person wrote most in this workspace, the earlier of two, and 10:00 with too few messages', async () => {
    const day = (d: number, clock: string) => `2027-05-${String(d).padStart(2, '0')}T${clock}:00+05:30`;
    const numbers = [IN(), IN(), IN(), IN(), IN()];
    const { id, targets, contacts } = await create(numbers, '2027-06-01T00:00:00Z', { sendTime: { ...TEN, mode: 'best' } });
    await wrote(pair.a, contacts[0], [day(10, '15:10'), day(11, '15:40'), day(12, '15:05'), day(12, '11:00'), day(13, '18:00')]);
    // Two hours as often: the earlier one. At night does not count.
    await wrote(pair.a, contacts[1], [day(10, '17:10'), day(11, '17:40'), day(12, '12:05'), day(13, '12:15'), day(13, '18:00'), ...[14, 15, 16].map((d) => day(d, '23:00'))]);
    // Four messages, and five on two days.
    await wrote(pair.a, contacts[2], [day(10, '15:10'), day(11, '15:40'), day(12, '15:05'), day(13, '15:05')]);
    await wrote(pair.a, contacts[3], [day(10, '15:10'), day(10, '15:20'), day(10, '15:30'), day(11, '15:40'), day(11, '15:50')]);
    // The same number wrote a lot to another business.
    const other = await people([numbers[4]], pair.b);
    await wrote(pair.b, other.contacts[0], [10, 11, 12, 13, 14, 15].map((d) => day(d, '16:00')));
    await work(id, '2027-06-01T00:00:00Z');
    const got = await times(id);
    expect(targets.map((to) => got[to])).toEqual(['2027-06-01T09:30Z', '2027-06-01T06:30Z', '2027-06-01T04:30Z', '2027-06-01T04:30Z', '2027-06-01T04:30Z']);
    // Even asked for by its id, another workspace's contact has nothing here.
    expect(await worker((tx) => bestHoursOf(tx, pair.a.accountId, [{ contact: other.contacts[0], zone: 'Asia/Kolkata' }], [16], new Date('2027-06-01T00:00:00Z')))).toEqual(new Map());
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toHaveLength(5);
  });

  it('the plan has no room in the new month: the campaign pauses, also without a daily limit; Resume says so', async () => {
    const plan = 'localtime';
    const { id } = await create([IN()], new Date(Date.now() - 40 * 86_400_000).toISOString(), { sendTime: { mode: 'local', start: 0, latest: 1439 } });
    await q("UPDATE broadcast_recipients SET created_at=created_at - interval '40 days' WHERE broadcast_id=$1", [id]);
    await q(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Local','{"broadcasts":true,"campaign_scheduling":true}','{"messages_monthly":0}')`, [plan]);
    await q('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2)', [pair.a.accountId, plan]);
    try {
      await work(id, new Date());
      expect(calls).toEqual([]);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'plan_limit' });
      expect(await resume(id, 'pending')).toBe(402);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [pair.a.accountId]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });

  it('Meta slows the number down for too long: the campaign tries again an hour later and says so, instead of standing still', async () => {
    const { id } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    await q("DELETE FROM jobs WHERE payload->>'broadcastId'=$1", [id]);
    answer = () => refuse(130429, 429);
    await pass(id, '2027-06-01T04:30:30Z', { throttles: 1000 });
    expect((await jobs(id)).map((j) => iso(j.run_at)?.slice(0, 16))).toEqual(['2027-06-01T05:30']);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_until: (await jobs(id))[0].run_at, waiting_reason: 'retry' });
    answer = accept;
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toHaveLength(2);
    expect(await campaign(id)).toMatchObject({ status: 'sent', waiting_until: null });
  });

  it('Meta refuses every try for a day: the campaign pauses once and tells the admins; Resume starts counting again', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z');
    answer = () => refuse(130429, 429);
    // Seven tries of growing distance, then an hour, again and again; the person's own day ends in between.
    let last = new Date(0);
    for (let i = 0; i < 400 && (await jobs(id)).length; i++) await work(id, last = (await jobs(id))[0].run_at);
    const { paused_at: at, ...paused } = (await q('SELECT status, pause_reason, paused_at FROM broadcasts WHERE id=$1', [id]))[0];
    expect(paused).toEqual({ status: 'paused', pause_reason: 'not_sending' });
    expect(at).toBeTruthy();
    expect(await jobs(id)).toEqual([]);
    const told = await q("SELECT title FROM notifications WHERE account_id=$1 AND title='Campaign paused: nothing sent for a day'", [pair.a.accountId]);
    expect(told.length).toBeGreaterThan(0);
    const days = new Set((await q("SELECT payload->'notSending'->>'since' AS since FROM jobs WHERE payload->>'broadcastId'=$1 AND payload ? 'notSending'", [id])).map((r) => r.since));
    expect(days.size, 'counted from the first try on').toBe(1);
    expect(last.getTime() - Number([...days][0])).toBeGreaterThanOrEqual(86_400_000);
    // After Resume one more failure is not the end, and a send clears the count.
    expect(await resume(id, 'pending')).toBe(202);
    await q("UPDATE jobs SET payload=payload || '{\"throttles\":1000}' WHERE payload->>'broadcastId'=$1 AND status='pending'", [id]);
    await work(id, '2027-06-10T04:31:00Z');
    expect(await campaign(id)).toMatchObject({ status: 'sending', pause_reason: null, waiting_reason: 'retry' });
    answer = accept;
    await untilEnd(id, '2027-06-12T00:00:00Z');
    expect(accepted).toHaveLength(1);
  });

  it('a short slowdown keeps its own quick tries; one send in between starts the day without sends again', async () => {
    const { id } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    answer = () => refuse(130429, 429);
    await work(id, '2027-06-01T04:30:30Z');
    // Below the cap: tried again within minutes, not in an hour, and no day is counted.
    const [quick, ...others] = await jobs(id);
    expect(others).toEqual([]);
    expect(quick.run_at.getTime()).toBeLessThan(Date.parse('2027-06-01T04:50:00Z'));
    expect(quick.payload).not.toHaveProperty('notSending');
    expect((await campaign(id)).waiting_reason).not.toBe('retry');
    // It had failed for 23 hours when India got it; London's failure is a new one.
    await q("UPDATE jobs SET payload=payload || $2::jsonb WHERE payload->>'broadcastId'=$1 AND status='pending'", [id, JSON.stringify({ notSending: { since: Date.parse('2027-05-31T05:30:00Z'), tries: 23 } })]);
    answer = accept;
    await work(id, '2027-06-01T04:50:00Z');
    expect(accepted).toHaveLength(1);
    const [next] = await jobs(id);
    expect(next.payload).not.toHaveProperty('notSending');
    answer = () => refuse(130429, 429);
    await q("UPDATE jobs SET payload=payload || '{\"throttles\":1000}' WHERE payload->>'broadcastId'=$1 AND status='pending'", [id]);
    await work(id, '2027-06-01T09:00:30Z');
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'retry' });
  });

  it.each([
    ['its number is disconnected', () => connected(false), () => connected(true)],
    ['the workspace is on hold', () => q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason) VALUES($1,'admin_suspended',now(),'test')", [pair.a.accountId]),
      () => q('DELETE FROM account_lifecycle WHERE account_id=$1', [pair.a.accountId])],
    ['the plan has no campaigns', async () => {
      await q(`INSERT INTO plans(id,name,features,limits) VALUES('localtime_none','None','{"broadcasts":false}','{}')`);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'localtime_none')", [pair.a.accountId]);
    }, async () => {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [pair.a.accountId]);
      await q("DELETE FROM plans WHERE id='localtime_none'");
    }],
  ])('%s at 10:00 in India and fine again half an hour later: India an hour later, London at its own time, one job all along', async (_, stop, go) => {
    const { id, targets: [india, gb] } = await create([IN(), GB()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    const plain = await create([IN()], '2027-06-01T04:30:00Z', { sendTime: undefined });
    await stop();
    try {
      await work(id, '2027-06-01T04:30:30Z');
      expect((await jobs(id)).map((j) => iso(j.run_at)?.slice(0, 16))).toEqual(['2027-06-01T05:30']);
      expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'retry' });
      // One without times stays held until somebody resumes it, as before.
      await work(plain.id, '2027-06-01T04:30:30Z');
      expect(await jobs(plain.id)).toEqual([]);
    } finally { await go(); }
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted.map((a) => [a.to, a.at.slice(0, 16)])).toEqual([[india, '2027-06-01T05:30'], [gb, '2027-06-01T09:00']]);
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  it('a number that stays disconnected for a day: the campaign pauses with its reason, also one whose start was never claimed', async () => {
    const { id } = await create([IN()], '2027-06-01T05:00:00Z', { sendTime: { mode: 'local', start: 0, latest: 1439 } });
    await q("UPDATE broadcasts SET status='scheduled', scheduled_at='2027-05-31T18:30:00Z' WHERE id=$1", [id]);
    await connected(false);
    try {
      await work(id, '2027-06-01T05:00:00Z');
      expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'retry' });
      for (let i = 0; i < 40 && (await jobs(id)).length; i++) await work(id, (await jobs(id))[0].run_at);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'not_sending' });
      expect(calls).toEqual([]);
    } finally { await connected(true); }
  });

  it('disconnected for a moment on two days: it goes on; only the third failed try after a day pauses it', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z', { sendTime: { mode: 'local', start: 600, latest: 660 } });
    await work(id, '2027-06-01T00:00:00Z');
    /** The number is gone for the campaign's first minute of a day; an hour later the day's last hour is over. */
    const missed = async (day: string) => {
      await connected(false);
      try { await work(id, `${day}T04:31:00Z`); } finally { await connected(true); }
    };
    try {
      await missed('2027-06-01');
      expect((await jobs(id))[0].payload.notSending).toEqual({ since: Date.parse('2027-06-01T04:31:00Z'), tries: 1 });
      await work(id, '2027-06-01T05:31:00Z');
      expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'local_time', waiting_until: new Date('2027-06-02T04:30:00Z') });
      await missed('2027-06-02');
      expect(await campaign(id)).toMatchObject({ status: 'sending', pause_reason: null, waiting_reason: 'retry' });
      await work(id, '2027-06-02T05:31:00Z');
      await missed('2027-06-03');
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'not_sending' });
    } finally { await connected(true); }
  });

  it('a job on its last attempt: the next one is there before anything is sent, so neither a failure nor a worker that dies ends the campaign', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T00:00:00Z');
    const last = async (moment: string, lease?: () => void) => {
      const [job] = await q("UPDATE jobs SET status='failed', attempts=5 WHERE payload->>'broadcastId'=$1 AND status='pending' RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts", [id]);
      return at(moment, () => handleJob({ ...job, lease_token: randomUUID() }, lease));
    };
    let calledTimes = 0;
    await expect(last('2027-06-01T04:30:30Z', () => { if (++calledTimes > 1) throw new Error('Job lease lost'); })).rejects.toThrow('Job lease lost');
    expect((await jobs(id)).map((j) => iso(j.run_at)?.slice(0, 16))).toEqual(['2027-06-01T05:30']);
    // The queue never repeats a job with an unclear send, so that one leaves a job behind at its first attempt as well.
    const unclear = Object.assign(new Error('unclear'), { name: 'UncertainDispatchError' });
    const other = await create([IN()], '2027-06-01T00:00:00Z');
    await q("DELETE FROM jobs WHERE payload->>'broadcastId'=$1", [other.id]);
    calledTimes = 0;
    await expect(pass(other.id, '2027-06-01T04:30:30Z', {}, () => { if (++calledTimes > 1) throw unclear; })).rejects.toThrow('unclear');
    expect(await jobs(other.id)).toHaveLength(1);
    let whileSending = -1;
    answer = async () => { whileSending = (await jobs(id)).length; return accept(); };
    await last('2027-06-01T05:30:30Z');
    expect(whileSending).toBe(1);
    await untilEnd(id, '2027-06-02T00:00:00Z');
    expect(accepted).toHaveLength(1);
    expect(await campaign(id)).toMatchObject({ status: 'sent', waiting_until: null });
  });

  it.each([['with a time per person', { sendTime: TEN }], ['without times', { sendTime: undefined }]])('the chosen header picture goes out after Pause and Resume, %s, also when the jobs are gone', async (_, over) => {
    const chosen = 'https://files.example/chosen.png';
    const { id } = await create([IN()], '2027-06-01T00:00:00Z', { templateId: picture, headerMediaUrl: chosen, ...over });
    await at('2027-06-01T00:10:00Z', () => pauseBroadcast(pair.a.users.owner.context, id));
    await q("DELETE FROM jobs WHERE payload->>'broadcastId'=$1", [id]);
    expect(await resume(id, 'pending')).toBe(202);
    // In the job too, for a worker of the release before.
    expect((await jobs(id))[0].payload.headerMediaUrl).toBe(chosen);
    await untilEnd(id, '2027-06-02T00:00:00Z');
    await work(id, '2027-06-01T04:30:00Z');
    if (!accepted.length) await work(id, new Date());
    expect(headers).toEqual([chosen]);
    // A campaign from before the column: its own job still knows the file.
    headers.length = 0;
    const old = await create([IN()], '2027-06-01T00:00:00Z', { templateId: picture, headerMediaUrl: chosen, ...over });
    await q('UPDATE broadcasts SET header_media_url=NULL WHERE id=$1', [old.id]);
    await at('2027-06-01T00:10:00Z', () => pauseBroadcast(pair.a.users.owner.context, old.id));
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [old.id]);
    expect(await resume(old.id, 'pending')).toBe(202);
    await work(old.id, new Date());
    if (!headers.length) await work(old.id, '2027-06-01T04:30:00Z');
    expect(headers).toEqual([chosen]);
  });

  it('a move of a time writes no realtime event; a new person, a send, a tap with a time and a deletion still do', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z');
    const events = async () => (await q("SELECT event_type FROM outbox_events WHERE account_id=$1 AND payload->'new'->>'broadcast_id'=$2 OR account_id=$1 AND payload->'old'->>'broadcast_id'=$2 ORDER BY created_at", [pair.a.accountId, id]))
      .map((r) => String(r.event_type).split('.')[1]);
    expect(await events()).toEqual(['INSERT']);
    await work(id, '2027-06-01T00:00:00Z');
    expect(Object.values(await times(id))).toEqual(['2027-06-01T04:30Z']);
    expect(await events()).toEqual(['INSERT']);
    await q("UPDATE broadcast_recipients SET send_after=now(), reply_handled_at=now() WHERE broadcast_id=$1", [id]);
    expect(await events()).toEqual(['INSERT', 'UPDATE']);
    await q("UPDATE broadcast_recipients SET status='sent', sent_at=now() WHERE broadcast_id=$1", [id]);
    await q('DELETE FROM broadcast_recipients WHERE broadcast_id=$1', [id]);
    expect(await events()).toEqual(['INSERT', 'UPDATE', 'UPDATE', 'DELETE']);
  });

  it('scheduled for a day: from its first minute, moved with it, and "Send now" counts from now', async () => {
    const { users: { owner } } = pair.a;
    const { tag } = await people([IN()]);
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const { id } = await createCampaign(owner.context, { name: 'Day', templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {}, whatsappConfigId: number,
      sendTime: TEN, scheduledAt: `${inDays(3)}T18:29:00Z` } as Parameters<typeof createCampaign>[1]);
    const start = async () => iso((await q('SELECT scheduled_at FROM broadcasts WHERE id=$1', [id]))[0].scheduled_at);
    expect(await start()).toBe(`${inDays(2)}T18:30Z`);
    await rescheduleBroadcast(owner.context, id, `${inDays(5)}T12:00:00Z`);
    expect(await start()).toBe(`${inDays(4)}T18:30Z`);
    expect(iso((await jobs(id))[0].run_at)).toBe(`${inDays(4)}T18:30Z`);
    await startScheduledNow(owner.context, id);
    await work(id, new Date(Date.now() + 1000));
    const [when] = Object.values(await times(id));
    expect(Date.parse(when!) - Date.now()).toBeLessThan(86_400_000);
  });

  it('30 days count the extra day, an offer must last until the last person, and the refused combinations say why', async () => {
    // Tomorrow at noon in India: in the last 20 minutes of a day there, an offer of 20 minutes does reach the next one.
    const soon = Math.ceil(Date.now() / 86_400_000) * 86_400_000 + 6.5 * 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'], now: soon });
    await limit(1);
    // Now is past somebody's 00:00 to 01:00 everywhere but there, so the first day is always over for them.
    const late = { sendTime: { mode: 'local', start: 0, latest: 1439 } };
    await expect(create(Array.from({ length: 30 }, IN), new Date(soon).toISOString(), late)).rejects.toThrow(/about 31 days/);
    await create(Array.from({ length: 29 }, IN), new Date(soon).toISOString(), late);
    await limit(null);
    const until = (ms: number) => ({ templateId: offer, sendExtras: { offerExpirationTimeMs: soon + ms }, ...late });
    await expect(create([IN()], new Date(soon).toISOString(), until(20 * 60_000))).rejects.toThrow(/offer ends before the last people|offer/i);
    await create([IN()], new Date(soon).toISOString(), until(3 * 86_400_000));
    await expect(create([IN()], new Date(soon).toISOString(), { sendWindow: { start: 540, end: 1260 } })).rejects.toThrow(/replaces the send window/);
    await expect(create([IN()], new Date(soon).toISOString(), { sendTime: { mode: 'local', start: 600, latest: 659 } })).rejects.toThrow();
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    await expect(create([IN()], new Date(soon).toISOString(), { abTest: { templateId: utility, variables: {}, holdout: { percent: 20, metric: 'read', waitHours: 4 } } })).rejects.toThrow(/holding people back/);
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    await q("UPDATE message_templates SET status='PENDING' WHERE id=$1", [utility]);
    try {
      await expect(create([IN()], new Date(soon).toISOString(), { templateId: utility, whenApproved: true })).rejects.toThrow(/waits for template approval/);
    } finally {
      await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [utility]);
    }
  });

  it('the wizard hears only counts; a draft keeps the choice and drops it while the switch is off', async () => {
    const context = pair.a.users.owner.context;
    const { tag } = await people([IN(), IN(), GB(), US()]);
    const audience = { type: 'tags', tagIds: [tag] };
    const now = new Date('2027-06-01T06:00:00Z');
    expect((await campaignReach(context, { audience, sendTime: TEN }, now)).times).toEqual({ unknownZone: 1, nextDay: 3, extraDays: 1, lastAt: '2027-06-02T04:30:00.000Z' });
    expect((await campaignReach(context, { audience, sendTime: { ...TEN, mode: 'best' } }, now)).times).toMatchObject({ unknownZone: 1, nextDay: null, extraDays: 1 });
    const csv = { type: 'csv', csvContacts: [{ phone: IN() }, { phone: GB() }, { phone: US() }] };
    expect((await campaignReach(context, { audience: csv, sendTime: TEN }, now)).times).toMatchObject({ unknownZone: 1, nextDay: 2 });
    expect(await campaignReach(context, { audience }, now)).not.toHaveProperty('times');
    const { id } = await saveCampaignDraft(context, { name: 'Draft', channel: 'whatsapp', templateId: template, variables: {}, audience, sendTime: TEN } as never) as { id: string };
    expect(await loadCampaignDraft(context, id)).toMatchObject({ sendTime: TEN });
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', 'TRUE');
    expect(await loadCampaignDraft(context, id)).not.toHaveProperty('sendTime');
    await expect(campaignReach(context, { audience, sendTime: TEN }, now)).rejects.toThrow(/not available/);
  });

  it('the database refuses a half setting, and another workspace neither reads nor moves a time', async () => {
    const { id } = await create([IN()], '2027-06-01T00:00:00Z');
    await expect(q("UPDATE broadcasts SET local_start=NULL WHERE id=$1", [id])).rejects.toThrow(/broadcasts_send_time_check/);
    await expect(q("UPDATE broadcasts SET send_time_mode='later' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_send_time_check/);
    await expect(q("UPDATE broadcasts SET local_latest=local_start+59 WHERE id=$1", [id])).rejects.toThrow(/broadcasts_send_time_check/);
    await expect(q("UPDATE broadcasts SET waiting_reason='later' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_waiting_reason_check/);
    await work(id, '2027-06-01T00:00:00Z');
    const foreign = { accountId: pair.b.accountId, role: 'owner' as const };
    expect(await withTenant(foreign, (tx) => tx.$executeRaw`UPDATE broadcast_recipients SET send_after=now() WHERE broadcast_id=${id}::uuid`, getWorkerPrisma())).toBe(0);
    expect(await withTenant(foreign, (tx) => tx.$queryRaw`SELECT send_after FROM broadcast_recipients WHERE broadcast_id=${id}::uuid`, getWorkerPrisma())).toEqual([]);
  });

  it('a CSV and a segment: the people of the file are new, and the wizard counted the same as the worker plans', async () => {
    const context = pair.a.users.owner.context;
    const made = '2027-06-01T06:00:00Z';
    const numbers = [IN(), GB(), US()], csv = { type: 'csv' as const, consentConfirmed: true, csvContacts: numbers.map((phone) => ({ phone })) };
    const counted = (await campaignReach(context, { audience: csv, sendTime: TEN }, new Date(made))).times!;
    const { id } = await createCampaign(context, { name: 'File', templateId: template, audience: csv, variables: {}, whatsappConfigId: number, sendTime: TEN } as Parameters<typeof createCampaign>[1]);
    await q('UPDATE broadcasts SET created_at=$2 WHERE id=$1', [id, made]);
    await q("UPDATE jobs SET run_at=$2 WHERE payload->>'broadcastId'=$1", [id, made]);
    await work(id, made);
    const [india, gb, us] = numbers.map((n) => n.slice(1));
    expect(await times(id)).toEqual({ [india]: '2027-06-02T04:30Z', [gb]: '2027-06-01T09:00Z', [us]: '2027-06-02T04:30Z' });
    expect(counted).toMatchObject({ unknownZone: 1, nextDay: 2, lastAt: '2027-06-02T04:30:00.000Z' });
    await untilEnd(id, '2027-06-03T00:00:00Z');
    expect(accepted).toHaveLength(3);
    const { tag } = await people([EG()]);
    const [{ id: segmentId }] = await q('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4) RETURNING id::text', [pair.a.accountId, pair.a.users.owner.userId, randomUUID(),
      { conditions: [{ field: 'tags', op: 'has_any', tagIds: [tag] }] }]);
    const audience = { type: 'segment' as const, segmentId };
    expect((await campaignReach(context, { audience, sendTime: TEN }, new Date(made))).times).toMatchObject({ unknownZone: 0, nextDay: 0 });
    const segment = await createCampaign(context, { name: 'Segment', templateId: template, audience, variables: {}, whatsappConfigId: number, sendTime: { ...TEN, mode: 'best' } } as Parameters<typeof createCampaign>[1]);
    await pass(segment.id, new Date().toISOString());
    expect(Object.values(await times(segment.id))).toEqual([expect.any(String)]);
  });

  it('best times of 1,000 people among 100,000 messages: through the indexes, far below the time a transaction has', async () => {
    const { accountId, users: { owner } } = pair.a;
    // Two thousand chats of fifty messages in the last eighty days, most often around 15:00 in India. No triggers: only the reading counts here.
    await q(`SET session_replication_role = replica;
      WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone) SELECT '${accountId}','${owner.userId}','Load','+91981'||(1000000+i) FROM generate_series(1,2000) i RETURNING id),
      v AS (INSERT INTO conversations(account_id,user_id,contact_id) SELECT '${accountId}','${owner.userId}',id FROM c RETURNING id)
      INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
        SELECT '${accountId}', v.id, CASE WHEN i % 5 = 0 THEN 'agent' ELSE 'customer' END, 'text', 'hi', date_trunc('day', now()) - i * interval '1 day 14 hours' + interval '9 hours 30 minutes' FROM v, generate_series(1,50) i;
      RESET session_replication_role; ANALYZE contacts; ANALYZE conversations; ANALYZE messages;`);
    const contacts = (await q("SELECT id::text FROM contacts WHERE account_id=$1 AND name='Load' ORDER BY id LIMIT 1000", [accountId])).map((r) => ({ contact: r.id as string, zone: 'Asia/Kolkata' }));
    const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
    let plan = '', took = 0;
    await worker(async (tx) => {
      const explaining = { $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        plan = JSON.stringify(await tx.$queryRaw(Prisma.sql([`EXPLAIN (FORMAT JSON) ${strings[0]}`, ...strings.slice(1)], ...values)));
        const began = performance.now();
        const rows = await tx.$queryRaw(strings, ...values);
        took = performance.now() - began;
        return rows;
      } } as unknown as TenantTransaction;
      expect((await bestHoursOf(explaining, accountId, contacts, hours, new Date())).size).toBe(1000);
    });
    expect(took).toBeLessThan(5_000);
    expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"messages"/);
    await q(`SET session_replication_role = replica; DELETE FROM messages WHERE account_id='${accountId}' AND conversation_id IN (SELECT v.id FROM conversations v JOIN contacts c ON c.id=v.contact_id WHERE c.name='Load');
      DELETE FROM conversations WHERE contact_id IN (SELECT id FROM contacts WHERE name='Load' AND account_id='${accountId}'); DELETE FROM contacts WHERE name='Load' AND account_id='${accountId}'; RESET session_replication_role;`);
  });

  it('50,000 people of whom only the last group is due: they get it, quickly, through the index with the rights of the worker', async () => {
    const { id, targets } = await create([GB(), GB()], '2027-06-01T00:00:00Z');
    // Older rows whose time is still to come, and as many of another campaign that were sent.
    const other = await create([IN()], '2027-06-01T00:00:00Z');
    // Without triggers: only what the worker does counts here.
    const quickly = (sql: string) => q(`SET session_replication_role = replica; ${sql}; RESET session_replication_role;`);
    await quickly(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,send_after,created_at) SELECT '${pair.a.accountId}','${id}','pending',timestamptz '2027-06-02T04:30:00Z',now() - interval '1 day' FROM generate_series(1,49998);
      INSERT INTO broadcast_recipients(account_id,broadcast_id,status,sent_at) SELECT '${pair.a.accountId}','${other.id}','sent',now() - interval '30 days' FROM generate_series(1,20000)`);
    await q('ANALYZE broadcast_recipients');
    const began = performance.now();
    await work(id, '2027-06-01T00:00:00Z');
    await work(id, '2027-06-01T09:00:00Z');
    expect(performance.now() - began).toBeLessThan(20_000);
    expect(accepted.map((a) => a.to).sort()).toEqual([...targets].sort());
    expect((await campaign(id)).waiting_until).toEqual(new Date('2027-06-02T04:30:00Z'));
    expect(await jobs(id)).toHaveLength(1);
    const plans = await worker(async (tx) => {
      const [who] = await tx.$queryRaw<{ bypass: boolean }[]>`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname=current_user`;
      expect(who.bypass, 'not the owner').toBe(false);
      const out: string[] = [];
      for (const sql of [withoutTimeSql(pair.a.accountId, id), dueSql(pair.a.accountId, id, new Date('2027-06-01T09:00:00Z')), nextTimeSql(pair.a.accountId, id)])
        out.push(JSON.stringify(await tx.$queryRaw(Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`)));
      return out;
    });
    for (const plan of plans) {
      expect(plan).toContain('broadcast_recipients_send_after_idx');
      expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"broadcast_recipients"/);
    }
    // Everybody without a time yet: planned in batches within one pass.
    await quickly(`UPDATE broadcast_recipients SET send_after=NULL WHERE broadcast_id='${id}' AND contact_id IS NULL`);
    const planning = performance.now();
    await work(id, '2027-06-01T10:00:00Z');
    await pass(id, '2027-06-01T10:00:00Z');
    const [{ left }] = await q("SELECT count(*)::int AS left FROM broadcast_recipients WHERE broadcast_id=$1 AND status='pending' AND send_after IS NULL", [id]);
    expect(performance.now() - planning).toBeLessThan(60_000);
    expect(await q("SELECT count(*)::int AS n FROM outbox_events WHERE account_id=$1 AND event_type='broadcast_recipients.UPDATE' AND payload->'new'->>'broadcast_id'=$2 AND payload->'new'->>'status'='pending'", [pair.a.accountId, id])).toEqual([{ n: 0 }]);
    expect(left).toBe(0);
    await quickly(`DELETE FROM broadcast_recipients WHERE broadcast_id IN ('${id}','${other.id}') AND contact_id IS NULL`);
  });
});
