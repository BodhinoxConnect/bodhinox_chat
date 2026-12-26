// ie-e on PostgreSQL: a campaign pauses at its cap with the rest pending, two workers cannot both take the last of a
// cap, a person is counted once, a missing price is "cannot estimate" and never zero, and nothing resumes by itself.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: meta.send,
}));

import { pauseReasonKey } from '@/components/broadcasts/broadcast-display';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { createBroadcast } from '@/lib/whatsapp/broadcast-core';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  campaignCostStatus, claimCampaignCost, costCapStillReached, readWorkspaceCost, saveMonthlyCap, setCampaignCostCap,
} from './cost-cap';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { unpauseBroadcast } from './pause';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userId = randomUUID(), agentId = randomUUID();
const templateId = randomUUID(), utilityId = randomUUID();
const owner: TenantContext = { accountId: A, userId, role: 'owner' };
const agent: TenantContext = { accountId: A, userId: agentId, role: 'agent' };
const PRICE = 86.31, UNITS = 863_100;
const seed = String(Date.now()).slice(-6);
let db: pg.Client;
let phones = 0;
let savedRates: Record<string, unknown>[] = [];
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const india = () => `+9198${seed.slice(0, 4)}${String(phones++).padStart(4, '0')}`;
const dubai = () => `+97150${seed.slice(0, 5)}${String(phones++).padStart(2, '0').slice(-2)}`;
const many = (n: number, phone = india) => Array.from({ length: n }, phone);

/** A sending dashboard campaign with pending people, in the order given. */
const campaign = async (to: string[], cap: number | null = null, accountId = A) => {
  const { broadcastId } = await createBroadcast(createAdminClient({ accountId, role: 'owner' }), accountId, userId,
    { name: 'Diwali offer', templateName: 'promo', recipients: to.map((phone) => ({ to: phone })) });
  await q("UPDATE broadcasts SET cost_cap_minor=$2, status='sending' WHERE id=$1", [broadcastId, cap]);
  return broadcastId;
};
const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: A,
  payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
const row = async (id: string) => (await q('SELECT status, pause_reason, cost_cap_hit FROM broadcasts WHERE id=$1', [id]))[0];
const people = (id: string) => q('SELECT id::text, status, cost_claimed_minor::float8 AS cost FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, id', [id]);
const spend = async (id: string) => (await q('SELECT claimed_minor::float8 AS claimed, messages, unpriced FROM campaign_cost_spend WHERE broadcast_id=$1', [id]))[0];
const intents = (id: string) => q('SELECT idempotency_key FROM outbound_intents WHERE idempotency_key LIKE $1', [`%:broadcast:${id}:%`]);
const laterJobs = (id: string) => q("SELECT 1 FROM jobs WHERE dedupe_key LIKE $1 AND dedupe_key NOT LIKE '%:initial'", [`broadcast:${id}:%`]);
const items = async (id: string, from = 0, to = 50, units: number | null = UNITS) => (await people(id)).slice(from, to).map((r) => ({ id: r.id as string, units }));
const monthlyCap = (cap: number | null, accountId = A) => q(`INSERT INTO campaign_cost_settings(account_id,monthly_cap_minor) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET monthly_cap_minor=EXCLUDED.monthly_cap_minor`, [accountId, cap]);

describe.skipIf(!ownerUrl || !workerUrl)('campaign cost cap on PostgreSQL (ie-e)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const [{ role }] = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    // The rate card is shared by every workspace: other tests' INR rows are put back afterwards.
    savedRates = await q("DELETE FROM rate_cards WHERE currency='INR' RETURNING category, country_code, currency, price_minor");
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Cost owner','test-only-hash'),($3,$4,'Cost agent','test-only-hash')",
      [userId, `${userId}@example.invalid`, agentId, `${agentId}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Cost A',$3),($2,'Cost B',$3)", [A, B, userId]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner'),($1,$4,'agent')", [A, B, userId, agentId]);
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$3,$4,$6,'connected'),($2,$3,$5,$6,'connected')`,
      [A, B, userId, `test-${A}`, `test-${B}`, encrypt('test-only-token')]);
    await q(`INSERT INTO message_templates(id,account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$3,$5,'promo','en_US','Marketing','APPROVED','Come back'), ($2,$3,$5,'notice','en_US','Utility','APPROVED','Your order'),
      (gen_random_uuid(),$4,$5,'promo','en_US','Marketing','APPROVED','Come back')`, [templateId, utilityId, A, B, userId]);
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    meta.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await q('DELETE FROM campaign_cost_spend WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM campaign_cost_settings WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q("DELETE FROM rate_cards WHERE currency='INR'");
    await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','IN','INR',$1)", [PRICE]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q("DELETE FROM rate_cards WHERE currency='INR'");
      for (const r of savedRates)
        await q('INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES($1,$2,$3,$4)', [r.category, r.country_code, r.currency, r.price_minor]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userId, agentId]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('pauses at the cap: five sent, seven untouched, one audit row and one alert', async () => {
    // Rs 5 covers five messages at 86.31 paise (431.55), not six (517.86).
    const id = await campaign(many(12), 500);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(5);
    expect(await intents(id)).toHaveLength(5);
    expect(await row(id)).toEqual({ status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'campaign' });
    const rows = await people(id);
    expect(rows.filter((r) => r.status === 'sent').map((r) => r.cost)).toEqual(Array(5).fill(PRICE));
    expect(rows.filter((r) => r.status === 'pending').map((r) => r.cost)).toEqual(Array(7).fill(null));
    expect(await spend(id)).toEqual({ claimed: 431.55, messages: 5, unpriced: 0 });
    expect(await q("SELECT user_id, metadata FROM audit_logs WHERE resource_id=$1 AND action='campaigns.paused_by_cost_cap'", [id]))
      .toEqual([{ user_id: null, metadata: { broadcast_id: id, hit: 'campaign' } }]);
    const alerts = await q('SELECT user_id::text, title, body FROM notifications WHERE account_id=$1 AND link=$2', [A, `/broadcasts/${id}`]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ user_id: userId, title: 'Campaign paused: cost cap reached' });
    expect(alerts[0].body).toContain('"Diwali offer"');
    expect(await laterJobs(id)).toEqual([]);
    // A queued pass of a paused campaign sends nothing.
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(5);
  });

  it('never lets two campaigns of a workspace pass the monthly limit together', async () => {
    await monthlyCap(900); // ten messages (863.1), not eleven
    for (let round = 0; round < 20; round++) {
      await q('DELETE FROM campaign_cost_spend WHERE account_id=$1', [A]);
      const [one, two] = [await campaign(many(8)), await campaign(many(8))];
      const granted = await Promise.all([claimCampaignCost(A, one, await items(one)), claimCampaignCost(A, two, await items(two))]);
      expect(granted[0] + granted[1]).toBe(10);
      expect((await q('SELECT sum(claimed_minor)::float8 AS n FROM campaign_cost_spend WHERE account_id=$1', [A]))[0].n).toBe(863.1);
    }
  });

  it('never lets two workers pass one campaign\'s cap together', async () => {
    for (let round = 0; round < 10; round++) {
      const id = await campaign(many(16), 900);
      const granted = await Promise.all([claimCampaignCost(A, id, await items(id, 0, 8)), claimCampaignCost(A, id, await items(id, 8, 16))]);
      expect(granted[0] + granted[1]).toBe(10);
      expect(await spend(id)).toEqual({ claimed: 863.1, messages: 10, unpriced: 0 });
    }
  });

  it('counts a person once: the same chunk, a throttled person and "Retry failed"', async () => {
    const id = await campaign(many(3), 300);
    expect(await claimCampaignCost(A, id, await items(id))).toBe(3);
    expect(await claimCampaignCost(A, id, await items(id))).toBe(3);
    const once = { claimed: 258.93, messages: 3, unpriced: 0 };
    expect(await spend(id)).toEqual(once);
    meta.send.mockRejectedValueOnce(new MetaApiError('Rate limit hit', { code: 130429, httpStatus: 400 }));
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(1);
    await pass(id);
    expect((await people(id)).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='Undelivered' WHERE id=$1", [(await people(id))[0].id]);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(meta.send).toHaveBeenCalledTimes(5);
    expect(await spend(id)).toEqual(once);
  });

  it('resumes only by hand, and sends only to the rest', async () => {
    const id = await campaign(many(7), 500);
    await pass(id);
    // 68 paise are left, less than one message: resuming would pause it again.
    expect(await costCapStillReached(agent, id)).toBe('campaign');
    await setCampaignCostCap(agent, id, { capMinor: 1000 });
    expect(await costCapStillReached(agent, id)).toBeNull();
    expect((await row(id)).status).toBe('paused');
    expect(await laterJobs(id)).toEqual([]);
    expect(await unpauseBroadcast(agent, id)).toBe(true);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(7);
    expect((await people(id)).every((r) => r.status === 'sent')).toBe(true);
    const keys = (await intents(id)).map((r) => r.idempotency_key.split(':')[3]);
    expect(new Set(keys).size).toBe(7);
    expect(await q("SELECT user_id::text, metadata FROM audit_logs WHERE resource_id=$1 AND action='campaigns.cost_cap_changed'", [id]))
      .toEqual([{ user_id: agentId, metadata: { broadcast_id: id, cap_minor: 1000, allow_unpriced: false } }]);
    // Finished: the cap can no longer be changed.
    await expect(setCampaignCostCap(agent, id, { capMinor: null })).rejects.toMatchObject({ status: 409 });
  });

  it('pauses at a person without a price, shows "cannot estimate", and sends them once an admin allows it', async () => {
    const id = await campaign(many(2, dubai), 500);
    await pass(id);
    expect(meta.send).not.toHaveBeenCalled();
    expect(await row(id)).toEqual({ status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'unpriced' });
    expect(await costCapStillReached(owner, id)).toBe('unpriced');
    // Once that country has a price, Resume works without an admin's exception.
    await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','AE','INR',200)");
    expect(await costCapStillReached(owner, id)).toBeNull();
    await q("DELETE FROM rate_cards WHERE currency='INR' AND country_code='AE'");
    // A cap another member changed meanwhile stays, and no price is needed for a change without a cap.
    await setCampaignCostCap(agent, id, { capMinor: 600 });
    await q("DELETE FROM rate_cards WHERE currency='INR'");
    await setCampaignCostCap(owner, id, { allowUnpriced: true });
    expect(await q("SELECT metadata FROM audit_logs WHERE resource_id=$1 AND action='campaigns.cost_cap_changed' AND user_id=$2", [id, userId]))
      .toEqual([{ metadata: { broadcast_id: id, allow_unpriced: true } }]);
    await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','IN','INR',$1)", [PRICE]);
    expect(await costCapStillReached(owner, id)).toBeNull();
    await unpauseBroadcast(owner, id);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await campaignCostStatus(owner, id)).toEqual({ cap_minor: 600, spent_minor: null, messages: 2, unpriced: 2, hit: null,
      unpriced_allowed: true, monthly_cap_minor: null, month_spent_minor: 0 });
  });

  it('refuses Resume after a "Retry failed" pass paused a finished campaign at its cap', async () => {
    const id = await campaign(many(2), 100);
    // One person was skipped before any claim (as the weekly limit does), the other takes the cap.
    const [skipped] = await people(id);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='Skipped' WHERE id=$1", [skipped.id]);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(1);
    expect((await row(id)).status).toBe('sent');
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(meta.send).toHaveBeenCalledTimes(1);
    expect(await row(id)).toEqual({ status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'campaign' });
    expect(await costCapStillReached(agent, id)).toBe('campaign');
    // A person Meta refused for good is never retried, so does not hold Resume back.
    await q('UPDATE broadcast_recipients SET error_code=131026 WHERE id=$1', [skipped.id]);
    expect(await costCapStillReached(agent, id)).toBeNull();
    // While someone is pending only they count: a failed person without a price does not refuse them.
    await q("UPDATE broadcasts SET cost_cap_minor=500, cost_cap_hit='unpriced' WHERE id=$1", [id]);
    await q('UPDATE broadcast_recipients SET error_code=NULL WHERE id=$1', [skipped.id]);
    await q('UPDATE contacts SET phone=$2 WHERE id=(SELECT contact_id FROM broadcast_recipients WHERE id=$1)', [skipped.id, dubai()]);
    expect(await costCapStillReached(agent, id)).toBe('unpriced');
    await q("UPDATE broadcast_recipients SET status='pending', cost_claimed_minor=NULL WHERE broadcast_id=$1 AND id<>$2", [id, skipped.id]);
    expect(await costCapStillReached(agent, id)).toBeNull();
  });

  it('asks about the person who is really next, not a cheaper one further down', async () => {
    await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','AE','INR',400)");
    // Rs 4.80: one Indian message (86.31 paise) leaves room for four more of them, but not for the Rs 4 one that is next.
    const to = [india(), dubai(), india()];
    const id = await campaign(to, 480);
    for (const [n, phone] of to.entries()) // rows of one insert share created_at, and ids are random
      await q("UPDATE broadcast_recipients SET created_at=created_at + $3 * interval '1 second' WHERE broadcast_id=$1 AND contact_id=(SELECT id FROM contacts WHERE account_id=$4 AND phone_normalized=$2)",
        [id, phone.slice(1), n, A]);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({ status: 'paused', cost_cap_hit: 'campaign' });
    expect(await costCapStillReached(agent, id)).toBe('campaign');
    // Someone the send leaves out does not count: the next one after them fits.
    await q("UPDATE contacts SET opted_out_at=now() WHERE id IN (SELECT contact_id FROM broadcast_recipients WHERE broadcast_id=$1) AND phone LIKE '%97150%'", [id]);
    expect(await costCapStillReached(agent, id)).toBeNull();
  });

  describe('with quiet hours on (ie-a)', () => {
    // 22:00 in India, where people are held, and the 09:00 after it. In Dubai it is 20:30, still allowed.
    const NIGHT = new Date(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:30:00.000Z`);
    const OPEN = new Date(NIGHT.getTime() + 11 * 3_600_000);
    const at = (time: Date) => { vi.useFakeTimers({ toFake: ['Date'], now: time }); };
    const wakeUps = async (id: string) => (await q('SELECT payload FROM jobs WHERE dedupe_key LIKE $1', [`broadcast:${id}:guard:%`])).map((r) => r.payload);
    /** A campaign whose people are planned in the order given; returns their row ids in that order. */
    const inOrder = async (to: string[], cap: number) => {
      const id = await campaign(to, cap);
      for (const [n, phone] of to.entries())
        await q("UPDATE broadcast_recipients SET created_at=created_at + $3 * interval '1 second' WHERE broadcast_id=$1 AND contact_id=(SELECT id FROM contacts WHERE account_id=$4 AND phone_normalized=$2)",
          [id, phone.slice(1), n, A]);
      return { id, rows: (await people(id)).map((r) => r.id as string) };
    };
    beforeEach(async () => {
      vi.stubEnv('SEND_GUARD_ENABLED', 'true');
      await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','AE','INR',200)");
    });
    afterEach(() => { vi.useRealTimers(); });

    it('the wake-up of a held "Retry failed" claims only for the people it tries, and nobody twice', async () => {
      const { id, rows } = await inOrder([india(), india(), dubai(), india()], 1000);
      await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [id]);
      // The last person was sent to before, so this retry does not cover them.
      await q("UPDATE broadcast_recipients SET status='sent', error_message=NULL WHERE id=$1", [rows[3]]);
      at(NIGHT);
      meta.send.mockRejectedValueOnce(new MetaApiError('Refused', { code: 131000, httpStatus: 400 }));
      await pass(id, { scope: 'failed', retryId: randomUUID() });
      expect(await spend(id)).toEqual({ claimed: 200, messages: 1, unpriced: 0 });
      const [wakeUp, ...others] = await wakeUps(id);
      expect(others).toEqual([]);
      expect(wakeUp.recipientIds).toEqual(rows.slice(0, 2).sort());
      // Meta reports the last person as failed meanwhile: not one of the held people either.
      await q("UPDATE broadcast_recipients SET status='failed', error_message='Undelivered' WHERE id=$1", [rows[3]]);
      at(OPEN);
      await pass(id, wakeUp);
      await pass(id, wakeUp);
      expect(meta.send).toHaveBeenCalledTimes(3);
      expect((await people(id)).map((r) => [r.status, r.cost])).toEqual([['sent', PRICE], ['sent', PRICE], ['failed', 200], ['failed', null]]);
      expect(await spend(id)).toEqual({ claimed: 372.62, messages: 3, unpriced: 0 });
    });

    it('a waiting wake-up never resumes a campaign its cap paused; Resume then sends to everybody once', async () => {
      const { id, rows } = await inOrder([india(), dubai()], 100);
      await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE id=$1", [rows[1]]);
      at(NIGHT);
      await pass(id);
      const [wakeUp] = await wakeUps(id);
      expect(wakeUp).toMatchObject({ scope: 'pending' });
      // Another pass holds the first person again and stops at the cap (Rs 1) with the second.
      await q("UPDATE broadcast_recipients SET status='pending', error_message=NULL WHERE id=$1", [rows[1]]);
      await pass(id);
      const paused = { status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'campaign' };
      expect(await row(id)).toEqual(paused);
      const jobs = (await laterJobs(id)).length;
      at(OPEN);
      await pass(id, wakeUp);
      expect(meta.send).not.toHaveBeenCalled();
      expect(await row(id)).toEqual(paused);
      expect(await laterJobs(id)).toHaveLength(jobs);
      expect(await spend(id)).toBeUndefined();
      await setCampaignCostCap(agent, id, { capMinor: 1000 });
      await unpauseBroadcast(agent, id);
      at(new Date(OPEN.getTime() + 4 * 3_600_000)); // by then it is day in Dubai too
      await pass(id);
      await pass(id, wakeUp);
      expect(meta.send).toHaveBeenCalledTimes(2);
      expect(await spend(id)).toEqual({ claimed: 286.31, messages: 2, unpriced: 0 });
    });
  });

  it('gives the campaign page the reason of the pause, which no member can write', async () => {
    const id = await campaign(many(1), 500);
    const client = createAdminClient({ accountId: A, role: 'owner' });
    for (const hit of ['campaign', 'month', 'unpriced'] as const) {
      await q("UPDATE broadcasts SET status='paused', pause_reason='cost_cap', cost_cap_hit=$2 WHERE id=$1", [id, hit]);
      const { data } = await client.from('broadcasts').select('*').eq('id', id).single();
      expect(pauseReasonKey(data)).toBe(`cost_cap_${hit}`);
    }
  });

  it('lets an admin allow people without a price on an API campaign, which has no cap of its own', async () => {
    await monthlyCap(500);
    const id = await campaign([dubai()]);
    await q("UPDATE broadcasts SET kind='api' WHERE id=$1", [id]);
    expect(await claimCampaignCost(A, id, await items(id, 0, 1, null))).toBe(0);
    expect(await row(id)).toEqual({ status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'unpriced' });
    await expect(setCampaignCostCap(owner, id, { capMinor: 500, allowUnpriced: true })).rejects.toMatchObject({ status: 409 });
    expect(await costCapStillReached(owner, id)).toBe('unpriced');
    await setCampaignCostCap(owner, id, { allowUnpriced: true });
    expect(await costCapStillReached(owner, id)).toBeNull();
    expect((await row(id)).status).toBe('paused');
    await unpauseBroadcast(owner, id);
    expect(await claimCampaignCost(A, id, await items(id, 0, 1, null))).toBe(1);
  });

  it('counts people without a price when there is no cap, and cannot estimate without any price', async () => {
    const id = await campaign([dubai(), india()]);
    expect((await campaignCostStatus(owner, id))!.spent_minor).toBe(0);
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await campaignCostStatus(owner, id)).toMatchObject({ spent_minor: PRICE, messages: 2, unpriced: 1 });
    await q("DELETE FROM rate_cards WHERE currency='INR'");
    expect((await campaignCostStatus(owner, await campaign(many(1))))!.spent_minor).toBeNull();
  });

  it('pauses a second campaign at the monthly limit; last month does not count and deleting a campaign frees nothing', async () => {
    await monthlyCap(200);
    const first = await campaign(many(2));
    await q(`INSERT INTO campaign_cost_spend(account_id,month,broadcast_id,claimed_minor,messages)
      VALUES($1,(date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 month')::date,$2,5000,50)`, [A, randomUUID()]);
    await pass(first);
    expect(meta.send).toHaveBeenCalledTimes(2);
    await q('DELETE FROM broadcasts WHERE id=$1', [first]);
    const second = await campaign(many(2));
    await pass(second);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await row(second)).toEqual({ status: 'paused', pause_reason: 'cost_cap', cost_cap_hit: 'month' });
    expect(await costCapStillReached(agent, second)).toBe('month');
    expect(await withTenant(agent, (tx) => readWorkspaceCost(tx, A))).toEqual({ monthly_cap_minor: 200, month_spent_minor: 172.62, month_messages: 2,
      month_unpriced: 0, rate_available: { marketing: true, utility: false, authentication: false } });
  });

  it('keeps workspaces apart, and only admins may set the monthly limit', async () => {
    const mine = await campaign(many(1), 500);
    const theirs = await campaign(many(3), null, B);
    await monthlyCap(100, B);
    const inB: TenantContext = { accountId: B, userId, role: 'owner' };
    // B's campaign cannot be claimed as A's, nor read or changed from the other workspace.
    expect(await claimCampaignCost(A, theirs, await items(theirs))).toBe(0);
    expect(await claimCampaignCost(B, theirs, await items(theirs))).toBe(1);
    expect(await claimCampaignCost(A, mine, await items(mine))).toBe(1);
    expect(await campaignCostStatus(inB, mine)).toBeNull();
    expect(await campaignCostStatus(owner, mine)).toMatchObject({ month_spent_minor: PRICE, monthly_cap_minor: null });
    await expect(setCampaignCostCap(inB, mine, { capMinor: null })).rejects.toMatchObject({ status: 404 });
    await withTenant(owner, (tx) => saveMonthlyCap(tx, owner, 5000));
    const seen = await withTenant(inB, (tx) => tx.$queryRaw<{ spend: number; settings: number }[]>`
      SELECT (SELECT count(*)::int FROM campaign_cost_spend WHERE account_id=${A}::uuid) AS spend,
        (SELECT count(*)::int FROM campaign_cost_settings WHERE account_id=${A}::uuid) AS settings`);
    expect(seen).toEqual([{ spend: 0, settings: 0 }]);
    await expect(withTenant(agent, (tx) => saveMonthlyCap(tx, agent, 6000))).rejects.toThrow();
    expect((await q('SELECT monthly_cap_minor::int AS cap, updated_by::text FROM campaign_cost_settings WHERE account_id=$1', [A]))[0]).toEqual({ cap: 5000, updated_by: userId });
    await expect(withTenant(owner, (tx) => tx.$executeRaw`UPDATE campaign_cost_spend SET claimed_minor=0 WHERE account_id=${A}::uuid`, getPrisma())).rejects.toThrow();
  });

  it('writes nothing for a campaign that is not sending', async () => {
    const id = await campaign(many(2), 500);
    for (const status of ['paused', 'cancelled', 'scheduled']) {
      await q('UPDATE broadcasts SET status=$2 WHERE id=$1', [id, status]);
      expect(await claimCampaignCost(A, id, await items(id))).toBe(0);
      expect((await row(id)).status).toBe(status);
    }
    expect(await claimCampaignCost(A, randomUUID(), await items(id))).toBe(0);
    expect(await spend(id)).toBeUndefined();
    expect((await people(id)).map((r) => r.cost)).toEqual([null, null]);
  });

  it('stores the cap at creation, refuses it without a price or with the switch off', async () => {
    await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) ON CONFLICT DO NOTHING", [A, userId, india().slice(1)]);
    const input = (over: Record<string, unknown> = {}) => ({ name: `Cap ${randomUUID()}`, templateId, audience: { type: 'all' }, variables: {}, ...over });
    const cap = async (id: string) => (await q('SELECT cost_cap_minor::int AS cap FROM broadcasts WHERE id=$1', [id]))[0].cap;
    expect(await cap((await createCampaign(agent, input({ costCap: { capMinor: 50_000 } }))).id)).toBe(50_000);
    const utility = input({ templateId: utilityId, costCap: { capMinor: 50_000 } });
    await expect(createCampaign(agent, utility)).rejects.toMatchObject({ status: 400 });
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', '');
    const off = input({ costCap: { capMinor: 50_000 } });
    await expect(createCampaign(agent, off)).rejects.toMatchObject({ status: 400 });
    expect(await q('SELECT 1 FROM broadcasts WHERE name=ANY($1::text[])', [[utility.name, off.name]])).toEqual([]);
    const plain = await createCampaign(agent, input());
    expect(await cap(plain.id)).toBeNull();
    await pass(plain.id);
    expect(meta.send).toHaveBeenCalled();
    expect(await spend(plain.id)).toBeUndefined();
  });

  it('checks the stored values', async () => {
    const id = await campaign(many(1));
    await q("UPDATE broadcasts SET pause_reason='cost_cap', cost_cap_hit='month' WHERE id=$1", [id]);
    for (const cap of [99, 1_000_000_001]) {
      await expect(q('UPDATE broadcasts SET cost_cap_minor=$2 WHERE id=$1', [id, cap])).rejects.toThrow(/cost_cap_minor_check/);
      await expect(monthlyCap(cap)).rejects.toThrow(/monthly_cap_minor_check/);
    }
    await expect(q("UPDATE broadcasts SET cost_cap_hit='other' WHERE id=$1", [id])).rejects.toThrow(/cost_cap_hit_check/);
    await expect(q("UPDATE broadcasts SET pause_reason='other' WHERE id=$1", [id])).rejects.toThrow(/pause_reason_check/);
    await expect(q('UPDATE broadcast_recipients SET cost_claimed_minor=-1 WHERE broadcast_id=$1', [id])).rejects.toThrow(/cost_claimed_minor_check/);
  });

  it('keeps the cap in a draft only while the switch is on', async () => {
    const draft = { name: 'Draft', channel: 'whatsapp', templateId, audience: { type: 'all' }, costCap: { capMinor: 50_000 } };
    const { id } = await saveCampaignDraft(agent, draft);
    expect((await loadCampaignDraft(agent, id))?.costCap).toEqual({ capMinor: 50_000 });
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', '');
    expect(await loadCampaignDraft(agent, id)).not.toHaveProperty('costCap');
    const without = await saveCampaignDraft(agent, draft);
    vi.stubEnv('CAMPAIGN_COST_CAP_ENABLED', 'true');
    expect(await loadCampaignDraft(agent, without.id)).not.toHaveProperty('costCap');
  });
});
