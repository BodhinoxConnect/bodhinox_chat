// ie-a on PostgreSQL: a marketing campaign at night leaves its people pending with no outbound intent and one job at the
// opening time, then sends to each once; a person over the limit is a plain failed row; a utility campaign is never held.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: meta.send,
}));

import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { MARKETING_LIMIT_SKIP_MESSAGE } from '@/lib/send-guard/guard';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { createBroadcast } from './broadcast-core';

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

  it('holds everyone at night with one wake-up job, then sends to each once', async () => {
    await limit(1);
    const c = await campaign('promo', [india(), india()]);
    at(NIGHT);
    await pass(c.id);
    // A second pass meanwhile (Resume) adds no second wake-up.
    await pass(c.id);
    expect(meta.send).not.toHaveBeenCalled();
    expect((await people(c.id)).map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(await intents(c.id)).toEqual([]);
    expect(await ledger(c.contacts)).toBe(0);
    expect((await q('SELECT status, delivery_locked_at FROM broadcasts WHERE id=$1', [c.id]))[0]).toEqual({ status: 'sending', delivery_locked_at: null });
    const jobs = await queued(c.id);
    expect(jobs).toEqual([{ payload: { broadcastId: c.id, scope: 'pending', throttles: 0 }, run_at: OPEN }]);
    at(OPEN);
    await pass(c.id, jobs[0].payload);
    await pass(c.id, jobs[0].payload);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect((await people(c.id)).map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(await intents(c.id)).toEqual(['accepted', 'accepted']);
    expect(await ledger(c.contacts)).toBe(2);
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
