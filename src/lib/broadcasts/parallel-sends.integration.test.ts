// Backlog 81 on PostgreSQL, through the real roles, row-level security, worker job and queue rows: several messages of one campaign
// under way at once. Only Meta is replaced: each request waits until the test answers it, in any order.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

// What the default slots and 5 under way need (parallel-sends.ts). The pool is made on first use, so before everything else.
process.env.DB_POOL_SIZE = '17';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { createCampaign } from './create-campaign';
import { cancelRemainingBroadcast, pauseBroadcast, unpauseBroadcast } from './pause';
import { priceRefusedBefore, refusedLast } from './price-refusals';

const seed = String(Date.now()).slice(-5);
let phones = 0;
const phone = () => `+9197${seed}${String(phones++).padStart(3, '0')}`;

interface Call { to: string; from: string; at: number; done: boolean; reply: (response: Response) => void }

describe.skipIf(!fixtureDatabaseUrls())('Several messages of a campaign under way at once, on PostgreSQL (backlog 81)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  /** Two numbers of the workspace and one of the other workspace. */
  let A = '', B = '', foreign = '', template = '', foreignTemplate = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const refuse = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) no`, code } }, { status });

  /** Every request to Meta in order. `auto`: how it is answered at once (or a moment later); null: the test answers. */
  const calls: Call[] = [], accepted: string[] = [];
  let auto: ((call: Call) => Response | Promise<Response>) | null = null;
  let most = 0;
  const open = () => calls.filter((call) => !call.done);
  const until = async (what: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 15_000; !(await what());) {
      if (Date.now() > end) throw new Error(`Waited too long: ${what}`);
      await new Promise((done) => setTimeout(done, 5));
    }
  };
  /** Long enough for a wrong next send to reach Meta. */
  const quiet = () => new Promise((done) => setTimeout(done, 250));
  const answer = async (i: number, response: Response) => { await until(() => calls.length > i); calls[i].reply(response); };

  const people = async (list: string[], tenant = pair.a) => {
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [tenant.accountId, tenant.users.owner.userId, randomUUID()]);
    for (const to of list) {
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$3) RETURNING id::text', [tenant.accountId, tenant.users.owner.userId, to]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [tenant.accountId, id, tag]);
    }
    return { type: 'tags', tagIds: [tag] };
  };
  /** A campaign to new people, in the order of `targets`. */
  const create = async (n: number, over: Record<string, unknown> = {}, tenant = pair.a) => {
    const list = Array.from({ length: n }, phone);
    const own = tenant === pair.a;
    const { id } = await createCampaign(tenant.users.owner.context, { name: `Fast ${randomUUID()}`, templateId: own ? template : foreignTemplate,
      audience: await people(list, tenant), variables: {}, whatsappConfigId: own ? A : foreign, ...over } as Parameters<typeof createCampaign>[1]);
    for (const [i, to] of list.entries())
      await q(`UPDATE broadcast_recipients r SET created_at=now() - interval '1 hour' + $3 * interval '1 second' FROM contacts c
        WHERE r.broadcast_id=$1 AND c.id=r.contact_id AND c.phone=$2`, [id, to, i]);
    return { id: id as string, targets: list.map((to) => to.slice(1)) };
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}, assertLease?: () => void, accountId = pair.a.accountId) =>
    handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: accountId, payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() }, assertLease);
  const campaign = async (id: string) => (await q('SELECT status, pause_reason, waiting_reason, sent_count, failed_count, delivered_count, delivery_locked_at FROM broadcasts WHERE id=$1', [id]))[0];
  const states = async (id: string) => (await q(`SELECT status, error_code, outcome_uncertain_at IS NOT NULL AS unclear FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, id`, [id]))
    .map((r) => (r.unclear ? 'unclear' : r.error_code === null ? r.status : `${r.status} ${r.error_code}`));
  const jobs = (id: string) => q("SELECT payload, run_at, extract(epoch FROM run_at - now())::int AS wait FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND dedupe_key NOT LIKE '%:initial' ORDER BY run_at", [id]);
  const limit = (number: string, perDay: number) => q('INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,$3)', [pair.a.accountId, number, perDay]);
  const taken = async (number: string) => (await q('SELECT sum(taken)::int AS n FROM campaign_number_days WHERE whatsapp_config_id=$1', [number]))[0].n;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'parallel' });
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    const add = async (tenant: TenantPair['a'], name: string, main: boolean) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name)
      VALUES($1,$2,$3,$4,$5,'connected',$6,$7) RETURNING id::text`, [tenant.accountId, tenant.users.owner.userId, `${name}-${tenant.accountId}`, `waba-${tenant.accountId}`, encrypt('test-only-token'), main, name]))[0].id as string;
    A = await add(pair.a, 'A', true);
    B = await add(pair.a, 'B', false);
    foreign = await add(pair.b, 'F', true);
    const tpl = async (tenant: TenantPair['a']) => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'fast','en','Marketing','APPROVED','Our sale is on',$3) RETURNING id::text`, [tenant.accountId, tenant.users.owner.userId, `waba-${tenant.accountId}`]))[0].id as string;
    [template, foreignTemplate] = [await tpl(pair.a), await tpl(pair.b)];
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '5');
    vi.stubEnv('WHATSAPP_BULK_SENDS_PER_SECOND', '80');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = accepted.length = most = 0;
    auto = null;
    for (const table of ['campaign_number_days', 'campaign_number_limits']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [pair.a.accountId]);
    await q("UPDATE broadcast_recipients SET sent_at=sent_at - interval '400 days' WHERE account_id=$1 AND sent_at IS NOT NULL", [pair.a.accountId]);
    await q("UPDATE broadcasts SET status='cancelled' WHERE account_id=$1 AND status IN ('sending','paused','scheduled')", [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
      const parts = String(url).split('/');
      if (!['messages', 'marketing_messages'].includes(parts.pop()!)) throw new Error('unexpected request');
      const { to } = JSON.parse(String(init?.body));
      return new Promise<Response>((resolve) => {
        const call: Call = { to, from: parts.pop()![0], at: Date.now(), done: false, reply: (response) => {
          if (call.done) return;
          call.done = true;
          if (response.ok) accepted.push(to);
          resolve(response);
        } };
        calls.push(call);
        most = Math.max(most, open().length);
        if (auto) void Promise.resolve(auto(call)).then(call.reply);
      });
    }));
  });
  afterEach(() => {
    for (const call of open()) call.reply(accept());
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  /** An answer after 5 to 60 ms, so the answers come in another order than the requests. */
  const mixed = async (call: Call) => { await new Promise((done) => setTimeout(done, 5 + ((calls.indexOf(call) * 23) % 56))); return accept(); };

  it('five are under way at once and never more; everybody gets one message, in the order of the campaign', async () => {
    const { id, targets } = await create(14);
    const running = pass(id);
    await until(() => calls.length === 5);
    await quiet();
    expect(calls).toHaveLength(5);
    // One answer makes one place.
    calls[2].reply(accept());
    await until(() => calls.length === 6);
    await quiet();
    expect(calls).toHaveLength(6);
    auto = mixed;
    for (const call of open()) call.reply(accept());
    await running;
    expect(most).toBe(5);
    expect(calls.map((c) => c.to)).toEqual(targets);
    expect([...accepted].sort()).toEqual([...targets].sort());
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 14, failed_count: 0, delivery_locked_at: null });
    expect(await jobs(id)).toEqual([]);
  });

  it('off, invalid, or with a small connection pool: one after another', async () => {
    for (const [wanted, pool] of [['', '17'], ['1', '17'], ['five', '17'], ['5', '10']]) {
      vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', wanted);
      vi.stubEnv('DB_POOL_SIZE', pool);
      calls.length = accepted.length = most = 0;
      auto = mixed;
      const { id, targets } = await create(6);
      await pass(id);
      expect([wanted, pool, most]).toEqual([wanted, pool, 1]);
      expect(accepted).toEqual(targets);
    }
  });

  it('five under way fit in the connections a bulk slot gets, with the rest of the pool taken by the other slots', async () => {
    // A real worker pool of 5: what is left for one of the two bulk slots when the pool is 17. A send that held one connection
    // while it asked for a second would wait here until it fails.
    await disconnectDatabases();
    vi.stubEnv('DB_POOL_SIZE', '5');
    getWorkerPrisma();
    vi.stubEnv('DB_POOL_SIZE', '17');
    try {
      await limit(A, 100);
      const { id, targets } = await create(30);
      const running = pass(id);
      // All five answered at the same moment, so all five are saved at once while the next person is checked.
      for (let n = 5; n <= 30; n += 5) {
        await until(() => calls.length === n);
        for (const call of open()) call.reply(accept());
      }
      await running;
      expect(most).toBe(5);
      expect(calls.map((c) => c.to)).toEqual(targets);
      expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 30, failed_count: 0 });
    } finally {
      // The next test gets the pool of 17 again.
      await disconnectDatabases();
    }
  });

  it('two workers on one campaign: only one sends, and nobody gets it twice', async () => {
    const { id, targets } = await create(12);
    const running = Promise.all([pass(id), pass(id)]);
    await until(() => calls.length === 5);
    await quiet();
    expect(calls).toHaveLength(5);
    auto = mixed;
    for (const call of open()) call.reply(accept());
    await running;
    expect(calls.map((c) => c.to)).toEqual(targets);
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 12 });
  });

  it('who opts out or is blocked while others are under way is left out', async () => {
    await limit(A, 100);
    const { id, targets } = await create(9);
    const running = pass(id);
    await until(() => calls.length === 5);
    await q('UPDATE contacts SET opted_out_at=now() WHERE account_id=$1 AND phone=$2', [pair.a.accountId, `+${targets[5]}`]);
    await q('UPDATE contacts SET blocked_at=now() WHERE account_id=$1 AND phone=$2', [pair.a.accountId, `+${targets[7]}`]);
    auto = accept;
    for (const call of open()) call.reply(accept());
    await running;
    expect(calls.map((c) => c.to)).toEqual(targets.filter((_, i) => i !== 5 && i !== 7));
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 7, failed_count: 2 });
    expect(await taken(A)).toBe(7);
  });

  it('the rate per number stays: ten a second, however many are under way', async () => {
    vi.stubEnv('WHATSAPP_BULK_SENDS_PER_SECOND', '10');
    auto = async () => { await new Promise((done) => setTimeout(done, 350)); return accept(); };
    const { id } = await create(16);
    await pass(id);
    expect(most).toBeGreaterThan(2);
    expect(calls[15].at - calls[0].at).toBeGreaterThan(1400);
  });

  it('the daily limit is kept exactly, also by two campaigns at once, and the rest waits for the next day', async () => {
    await limit(A, 7);
    auto = mixed;
    const { id } = await create(12);
    await pass(id);
    expect(most).toBeGreaterThan(1);
    expect(accepted).toHaveLength(7);
    expect(await taken(A)).toBe(7);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit', sent_count: 7 });
    expect(await jobs(id)).toHaveLength(1);
    await limit(B, 9);
    calls.length = accepted.length = 0;
    const [one, two] = [await create(8, { whatsappConfigId: B }), await create(8, { whatsappConfigId: B })];
    await Promise.all([pass(one.id), pass(two.id)]);
    expect(accepted).toHaveLength(9);
    expect(await taken(B)).toBe(9);
  });

  it('with several numbers a full one holds only its own people', async () => {
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', 'true');
    await limit(B, 2);
    auto = mixed;
    const { id } = await create(12, { numbers: { mode: 'split', ids: [A, B] } });
    await pass(id);
    expect(calls.filter((c) => c.from === 'A')).toHaveLength(6);
    expect(calls.filter((c) => c.from === 'B')).toHaveLength(2);
    expect((await states(id)).filter((s) => s === 'pending')).toHaveLength(4);
  });

  it('the cost limit is kept exactly', async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
    const before = await q("DELETE FROM rate_cards WHERE currency='INR' RETURNING category, country_code, currency, price_minor");
    try {
      await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','IN','INR',100)");
      auto = mixed;
      const { id } = await create(12);
      await q('UPDATE broadcasts SET cost_cap_minor=750 WHERE id=$1', [id]);
      await pass(id);
      expect(most).toBeGreaterThan(1);
      expect(accepted).toHaveLength(7);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'cost_cap', sent_count: 7 });
      expect(await q('SELECT claimed_minor::int AS claimed, messages FROM campaign_cost_spend WHERE broadcast_id=$1', [id])).toEqual([{ claimed: 700, messages: 7 }]);
    } finally {
      await q("DELETE FROM rate_cards WHERE currency='INR'");
      for (const r of before) await q('INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES($1,$2,$3,$4)', [r.category, r.country_code, r.currency, r.price_minor]);
    }
  });

  it('Meta says too fast: nothing new starts, those under way are saved, one next pass a minute later', async () => {
    const { id, targets } = await create(9);
    const running = pass(id);
    await until(() => calls.length === 5);
    calls[1].reply(refuse(130429));
    await quiet();
    expect(calls).toHaveLength(5);
    for (const i of [4, 0, 3]) calls[i].reply(accept());
    await quiet();
    // Still waiting for the last one: neither ended nor went on.
    expect(calls).toHaveLength(5);
    expect(await jobs(id)).toEqual([]);
    calls[2].reply(accept());
    await running;
    expect(await states(id)).toEqual(['sent', 'pending', 'sent', 'sent', 'sent', ...Array(4).fill('pending')]);
    const [next, ...more] = await jobs(id);
    expect(more).toEqual([]);
    expect(next.payload).toMatchObject({ throttles: 1 });
    expect(next.wait).toBeGreaterThan(50);
    expect(next.wait).toBeLessThanOrEqual(60);
    auto = accept;
    await pass(id, next.payload);
    expect([...accepted].sort()).toEqual([...targets].sort());
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 9 });
  });

  it('a pass counts as one without progress only when nobody was reached, however many are refused as too fast', async () => {
    auto = () => refuse(130429);
    const { id } = await create(9);
    await pass(id, { throttles: 2 });
    expect((await jobs(id)).map((j) => [j.payload.throttles, Math.round(j.wait / 60)])).toEqual([[3, 4]]);
    expect(new Set(await states(id))).toEqual(new Set(['pending']));
    // The sixth in a row is the last one: the campaign shows as stopped part-way, as before.
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [id]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await pass(id, { throttles: 6 });
    expect(await jobs(id)).toEqual([]);
    expect(await campaign(id)).toMatchObject({ status: 'sending', sent_count: 0 });
  });

  it("Meta's spam limit in the middle pauses the campaign once those under way are saved, also beside a too fast", async () => {
    const { id } = await create(9);
    const running = pass(id);
    await until(() => calls.length === 5);
    calls[0].reply(refuse(130429));
    calls[3].reply(refuse(131048));
    await quiet();
    expect(await campaign(id)).toMatchObject({ status: 'sending' });
    for (const call of open()) call.reply(accept());
    await running;
    expect(calls).toHaveLength(5);
    expect(await states(id)).toEqual(['pending', 'sent', 'sent', 'pending', 'sent', ...Array(4).fill('pending')]);
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'spam_limit' });
    expect(await jobs(id)).toEqual([]);
  });

  it('cancelled in the middle: those under way arrive and are saved, nobody else gets it', async () => {
    const { id } = await create(12);
    const running = pass(id);
    await until(() => calls.length === 5);
    expect(await cancelRemainingBroadcast(pair.a.users.owner.context, id)).toEqual({ cancelled: 7, heldForReview: 5 });
    calls[1].reply(accept());
    await quiet();
    expect(calls).toHaveLength(5);
    for (const call of open()) call.reply(accept());
    await running;
    expect(calls).toHaveLength(5);
    expect(await states(id)).toEqual([...Array(5).fill('sent'), ...Array(7).fill('cancelled')]);
    expect(await campaign(id)).toMatchObject({ status: 'cancelled', sent_count: 5 });
  });

  it('cancelled while refused sends are saved: a deadlock ends neither the cancel nor the campaign', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deadlocks = async () => { await new Promise((done) => setTimeout(done, 1200)); return Number((await q('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()'))[0].deadlocks); };
    const { id } = await create(6);
    const [{ id: person }] = await q('SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at LIMIT 1', [id]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    const before = await deadlocks();
    // A refused send as it is saved: it holds the person, and then its count wants the campaign, which the cancel holds. This one
    // looks for a deadlock late, so PostgreSQL ends the cancel.
    const save = await fixtureOwnerPool().connect();
    try {
      await save.query("BEGIN; SET LOCAL deadlock_timeout='20s'");
      await save.query('SELECT 1 FROM broadcast_recipients WHERE id=$1 FOR UPDATE', [person]);
      const cancel = cancelRemainingBroadcast(pair.a.users.owner.context, id);
      await until(async () => (await q("SELECT 1 FROM pg_stat_activity WHERE usename='bodhinox_worker' AND wait_event_type='Lock' AND datname=current_database()")).length > 0);
      await save.query("UPDATE broadcast_recipients SET status='failed', error_message='no', error_code=131000 WHERE id=$1", [person]);
      await save.query('COMMIT');
      expect(await cancel).toEqual({ cancelled: 5, heldForReview: 0 });
    } finally {
      await save.query('ROLLBACK').catch(() => {});
      save.release();
    }
    expect(await deadlocks()).toBe(before + 1);
    expect(await states(id)).toEqual(['failed 131000', ...Array(5).fill('cancelled')]);
    expect(await campaign(id)).toMatchObject({ status: 'cancelled', failed_count: 1 });
    expect(await q("SELECT 1 FROM audit_logs WHERE action='campaigns.cancelled_remaining' AND resource_id=$1", [id])).toHaveLength(1);
  });

  it('a deadlock with a cancel never loses the answer of Meta: each is saved once, with its count and its place of the week', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit,quiet_hours_enabled) VALUES($1,2,false)', [pair.a.accountId]);
    try {
      for (const [tag, backup, answer, state] of [['', '', accept, 'sent'], ['', '', () => refuse(131000), 'failed 131000'], ['true', '', () => refuse(131000), 'failed 131000'],
        // The backup SMS (v2.3-d) saves both answers in a transaction of its own.
        ['', 'true', accept, 'sent'], ['', 'true', () => refuse(131000), 'failed 131000']] as const) {
        vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', tag);
        for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED']) vi.stubEnv(name, backup);
        calls.length = 0;
        auto = null;
        const { id } = await create(5);
        const [{ id: person }] = await q('SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at LIMIT 1', [id]);
        const running = pass(id);
        await until(() => calls.length === 5);
        // A cancel that read the open sends before this one began: it holds the campaign and wants the person. It looks for a
        // deadlock late, so PostgreSQL ends the save.
        const cancel = await fixtureOwnerPool().connect();
        try {
          await cancel.query("BEGIN; SET LOCAL deadlock_timeout='20s'");
          await cancel.query("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [id]);
          calls[0].reply(answer());
          await until(async () => (await q("SELECT 1 FROM pg_stat_activity WHERE usename='bodhinox_worker' AND wait_event_type='Lock' AND datname=current_database()")).length > 0);
          expect((await cancel.query("UPDATE broadcast_recipients SET status='cancelled' WHERE id=$1 AND status='pending'", [person])).rowCount, 'the save lost').toBe(1);
          await cancel.query('COMMIT');
        } finally {
          await cancel.query('ROLLBACK').catch(() => {});
          cancel.release();
        }
        for (const call of open()) call.reply(accept());
        await running;
        expect(await states(id)).toEqual([state, ...Array(4).fill('sent')]);
        expect(await campaign(id)).toMatchObject({ status: 'cancelled', sent_count: state === 'sent' ? 5 : 4, failed_count: state === 'sent' ? 0 : 1 });
        expect(await q('SELECT count(*)::int AS places FROM send_guard_ledger WHERE account_id=$1 AND guard_key LIKE $2', [pair.a.accountId, `%${person}%`])).toEqual([{ places: state === 'sent' ? 1 : 0 }]);
      }
    } finally {
      await q('DELETE FROM send_guard_settings WHERE account_id=$1', [pair.a.accountId]);
    }
  });

  it('cancelled while accepted and refused answers are saved: who Meta accepted is sent, whoever loses the deadlock', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let round = 0; round < 12; round++) {
      calls.length = 0;
      auto = null;
      const { id } = await create(8);
      const running = pass(id);
      await until(() => calls.length === 5);
      auto = (call) => (calls.indexOf(call) % 2 ? accept() : refuse(131000));
      for (const call of open()) call.reply(await auto(call));
      await new Promise((done) => setTimeout(done, round));
      // Null: the pass was quicker and had finished the campaign.
      const cancelled = await cancelRemainingBroadcast(pair.a.users.owner.context, id);
      await running;
      expect(await q(`SELECT r.status, i.status AS intent FROM broadcast_recipients r JOIN outbound_intents i ON i.account_id=r.account_id AND i.idempotency_key LIKE '%:broadcast:'||r.broadcast_id||':'||r.id||':%'
        WHERE r.broadcast_id=$1 AND i.status='accepted' AND (r.status<>'sent' OR r.whatsapp_message_id IS NULL)`, [id])).toEqual([]);
      const list = await states(id), figures = await campaign(id);
      if (cancelled) expect(figures.status).toBe('cancelled');
      expect(list).not.toContain('pending');
      expect(figures).toMatchObject({ sent_count: list.filter((one) => one === 'sent').length, failed_count: list.filter((one) => one.startsWith('failed')).length });
      expect(figures.sent_count).toBe(calls.filter((_, i) => i % 2).length);
    }
  });

  it('with the backup SMS on: each clear refusal starts one backup, an accepted or unclear one none, also after another pass', async () => {
    for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED']) vi.stubEnv(name, 'true');
    const { id, targets } = await create(9);
    await q('UPDATE broadcasts SET fallback_rule=$2::jsonb, fallback_max=10 WHERE id=$1', [id, JSON.stringify({ steps: [{ channel: 'sms', template_id: randomUUID(), values: {} }], on_marketing_limit: false, marketing: false })]);
    const answers = [() => refuse(131026), accept, () => refuse(131026, 500), () => refuse(131050)];
    // The first answers wait until five are under way, however slow the computer is.
    auto = async (call) => { await until(() => calls.length >= 5); return answers[targets.indexOf(call.to) % 4](); };
    await pass(id);
    await pass(id);
    expect(most).toBe(5);
    expect(calls.map((call) => call.to).sort()).toEqual([...targets].sort());
    expect(await states(id)).toEqual(targets.map((_, i) => ['failed 131026', 'sent', 'unclear', 'failed 131050'][i % 4]));
    expect(await q(`SELECT ltrim(c.phone, '+') AS phone, f.state, (SELECT count(*)::int FROM jobs j WHERE j.dedupe_key='fallback:'||f.id) AS jobs
      FROM message_fallbacks f JOIN contacts c ON c.id=f.contact_id WHERE f.source_id=$1 ORDER BY c.phone`, [id]))
      .toEqual([0, 4, 8].map((i) => ({ phone: targets[i], state: 'waiting', jobs: 1 })));
  });

  it('paused in the middle, then resumed: everybody gets it once', async () => {
    const { id, targets } = await create(12);
    const running = pass(id);
    await until(() => calls.length === 5);
    expect(await pauseBroadcast(pair.a.users.owner.context, id)).toBe(true);
    for (const call of open()) call.reply(accept());
    await running;
    expect(calls).toHaveLength(5);
    expect(await campaign(id)).toMatchObject({ status: 'paused', sent_count: 5, delivery_locked_at: null });
    await unpauseBroadcast(pair.a.users.owner.context, id);
    auto = mixed;
    await pass(id);
    expect(calls.map((c) => c.to)).toEqual(targets);
  });

  it('a worker that lost its job starts nothing new, saves those under way and gives the campaign back', async () => {
    const { id, targets } = await create(10);
    let lost = false;
    const running = pass(id, {}, () => { if (lost) throw new Error('Job lease lost'); }).catch((error: Error) => error.message);
    await until(() => calls.length === 5);
    lost = true;
    calls[3].reply(accept());
    await quiet();
    expect((await campaign(id)).delivery_locked_at).not.toBeNull();
    for (const call of open()) call.reply(accept());
    expect(await running).toBe('Job lease lost');
    expect(calls).toHaveLength(5);
    expect(await states(id)).toEqual([...Array(5).fill('sent'), ...Array(5).fill('pending')]);
    expect((await campaign(id)).delivery_locked_at).toBeNull();
    auto = mixed;
    await pass(id);
    expect(calls.map((c) => c.to)).toEqual(targets);
  });

  it('a crash leaves at most the five under way for review, and nobody is sent to again by itself', async () => {
    const { id, targets } = await create(9);
    const dead = pass(id);
    await until(() => calls.length === 5);
    calls[1].reply(accept());
    await until(async () => (await states(id))[1] === 'sent' && calls.length === 6);
    // The worker is gone; its lock runs out and another one takes over.
    await q("UPDATE broadcasts SET delivery_locked_at=now() - interval '31 minutes' WHERE id=$1", [id]);
    const before = [...calls];
    auto = accept;
    await pass(id);
    expect(calls.map((c) => c.to)).toEqual(targets);
    expect(await states(id)).toEqual(['unclear', 'sent', 'unclear', 'unclear', 'unclear', 'unclear', 'sent', 'sent', 'sent']);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(calls).toHaveLength(9);
    for (const call of before) call.reply(accept());
    await dead;
    expect(calls).toHaveLength(9);
  });

  it('the same phone twice: never at the same time, the second one after the first is done', async () => {
    const [twice, ...others] = [phone(), phone(), phone(), phone()];
    const list = [others[0], twice, twice, others[1], twice, others[2]];
    const { id } = await createCampaign(pair.a.users.owner.context, { name: 'File', templateId: template, variables: {}, whatsappConfigId: A,
      audience: { type: 'csv', consentConfirmed: true, allowDuplicates: true, csvContacts: list.map((p) => ({ phone: p })) } } as Parameters<typeof createCampaign>[1]) as { id: string };
    const order = (await q('SELECT ltrim(c.phone,\'+\') AS to FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY r.created_at, r.id', [id])).map((r) => r.to);
    expect(order.filter((to) => to === twice.slice(1))).toHaveLength(3);
    let together = 0;
    auto = async (call) => {
      together = Math.max(together, open().filter((c) => c.to === twice.slice(1)).length);
      await new Promise((done) => setTimeout(done, 60));
      return call.to === twice.slice(1) && calls.filter((c) => c.to === call.to).length === 1 ? refuse(131000) : accept();
    };
    await pass(id);
    expect(together).toBe(1);
    // The line stands still for them: nobody overtakes.
    expect(calls.map((c) => c.to)).toEqual(order);
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 5, failed_count: 1 });
  });

  describe('131061 (maximum price) twice in a row, by the order of the people', () => {
    beforeEach(async () => {
      vi.stubEnv('CAMPAIGN_PRICE_REFUSALS_ENABLED', 'true');
      vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
      await q("UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_api_status='ONBOARDED', marketing_api_refused_at=NULL WHERE id=$1", [A]);
    });
    afterEach(() => q('UPDATE whatsapp_config SET marketing_api_enabled=false WHERE id=$1', [A]));
    /** Whether the next pass would hear that the last person was refused with nobody reached since. */
    const before = async (id: string) => {
      const [{ id: recipientId }] = await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,status) VALUES($1,$2,'pending') RETURNING id::text", [pair.a.accountId, id]);
      const ask = (accountId: string) => withTenant({ accountId, role: 'owner' }, (tx) => priceRefusedBefore(tx, accountId, { broadcastId: id, recipientId, late: false, before: new Date(Date.now() + 1000) }), getWorkerPrisma());
      expect(await ask(pair.b.accountId)).toBe(false);
      return ask(pair.a.accountId);
    };

    it('someone reached in between who answers last still counts', async () => {
      const { id } = await create(5);
      const running = pass(id);
      await answer(2, refuse(131061));
      await answer(0, refuse(131061));
      await until(() => calls.length === 5);
      await quiet();
      expect((await campaign(id)).status).toBe('sending');
      for (const i of [4, 3, 1]) { calls[i].reply(accept()); await quiet(); }
      await running;
      expect(await states(id)).toEqual(['failed -131061', 'sent', 'failed -131061', 'sent', 'sent']);
      expect((await campaign(id)).status).toBe('sent');
    });

    it('two neighbours pause, whoever answers first; later people who were reached do not hide it', async () => {
      const { id } = await create(5);
      const running = pass(id);
      await until(() => calls.length === 5);
      for (const i of [4, 3]) calls[i].reply(accept());
      await quiet();
      calls[2].reply(refuse(131061));
      await quiet();
      calls[1].reply(refuse(131061));
      await quiet();
      calls[0].reply(accept());
      await running;
      expect(await states(id)).toEqual(['sent', 'failed -131061', 'pending', 'sent', 'sent']);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'max_price' });
    });

    it('everybody refused: one fails, the others under way stay unsent', async () => {
      auto = () => refuse(131061);
      const { id } = await create(9);
      await pass(id);
      expect(await states(id)).toEqual(['failed -131061', ...Array(8).fill('pending')]);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'max_price' });
    });

    it('the next pass reads the same order from the database', async () => {
      // Refused first, but answered last: people after them were reached.
      const one = await create(4);
      let running = pass(one.id);
      await until(() => calls.length === 4);
      for (const i of [3, 0, 2]) calls[i].reply(accept());
      await quiet();
      calls[1].reply(refuse(131061));
      await running;
      expect(await states(one.id)).toEqual(['sent', 'failed -131061', 'sent', 'sent']);
      expect(await before(one.id)).toBe(false);
      // The last person was refused at once, the ones before were accepted later.
      calls.length = 0;
      const two = await create(4);
      running = pass(two.id);
      await until(() => calls.length === 4);
      calls[3].reply(refuse(131061));
      await quiet();
      for (const i of [2, 0, 1]) calls[i].reply(accept());
      await running;
      expect(await states(two.id)).toEqual(['sent', 'sent', 'sent', 'failed -131061']);
      const [{ key, at }] = await q("SELECT idempotency_key AS key, updated_at AS at FROM outbound_intents WHERE status='failed' AND idempotency_key LIKE $1", [`${pair.a.accountId}:broadcast:${two.id}:%`]);
      await withTenant({ accountId: pair.b.accountId, role: 'owner' }, (tx) => refusedLast(tx, pair.b.accountId, key.slice(37)), getWorkerPrisma());
      expect((await q('SELECT updated_at AS at FROM outbound_intents WHERE idempotency_key=$1', [key]))[0].at).toEqual(at);
      expect(await before(two.id)).toBe(true);
    });
  });

  it("Meta's statuses arrive while the answers are saved: no deadlock, and every count is right", async () => {
    const deadlocks = async () => Number((await q('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()'))[0].deadlocks);
    const { id } = await create(60);
    const start = await deadlocks();
    const statuses: Promise<void>[] = [];
    const report = async (messageId: string) => {
      for (const status of ['sent', 'delivered', 'read']) {
        // As the webhook job does: until the message is known.
        await until(async () => (await q('SELECT 1 FROM broadcast_recipients WHERE whatsapp_message_id=$1', [messageId])).length > 0);
        await applyProviderStatus(pair.a.accountId, { id: messageId, status, timestamp: String(Math.floor(Date.now() / 1000)) } as Parameters<typeof applyProviderStatus>[1]);
      }
    };
    auto = async (call) => {
      const messageId = `wamid.${randomUUID()}`, refused = calls.indexOf(call) % 6 === 5;
      if (!refused) statuses.push(report(messageId));
      await new Promise((done) => setTimeout(done, 30));
      if (refused) return refuse(131000);
      return Response.json({ messages: [{ id: messageId }] });
    };
    await pass(id);
    await Promise.all(statuses);
    expect(most).toBeGreaterThan(1);
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 50, delivered_count: 50, failed_count: 10 });
    expect(await deadlocks()).toBe(start);
  });

  it('Retry failed sends each failed person once more', async () => {
    auto = (call) => (calls.indexOf(call) % 2 ? refuse(131000) : accept());
    const { id } = await create(10);
    await pass(id);
    expect(await campaign(id)).toMatchObject({ sent_count: 5, failed_count: 5 });
    calls.length = 0;
    auto = mixed;
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(calls).toHaveLength(5);
    expect(new Set(accepted).size).toBe(10);
    expect(await campaign(id)).toMatchObject({ status: 'sent', sent_count: 10, failed_count: 0 });
  });

  it('two workspaces at once: each limit counts only its own messages', async () => {
    await limit(A, 3);
    auto = mixed;
    const [own, other] = [await create(8), await create(8, {}, pair.b)];
    await Promise.all([pass(own.id), pass(other.id, {}, undefined, pair.b.accountId)]);
    expect(accepted.filter((to) => own.targets.includes(to))).toHaveLength(3);
    expect(accepted.filter((to) => other.targets.includes(to))).toHaveLength(8);
    expect(await q('SELECT 1 FROM campaign_number_days WHERE account_id=$1', [pair.b.accountId])).toEqual([]);
  });
});
