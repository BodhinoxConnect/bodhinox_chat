import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { numberDailyLimit } from '@/lib/broadcasts/create-campaign';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from './ingest';
import { reserveBulkSendSlot } from './send-pacing';
import { haltCampaigns } from './send-refusals';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let numberA1 = '', numberA2 = '', numberA3 = '';

const worker = <T>(accountId: string, fn: Parameters<typeof withTenant<T>>[1]) =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

async function campaign(configId: string, status = 'sending', template = 'promo'): Promise<string> {
  return (await owner.query(
    `INSERT INTO broadcasts(account_id,user_id,name,template_name,status,whatsapp_config_id)
     VALUES($1,$2,'Launch',$3,$4,$5) RETURNING id`, [accountA, ownerA, template, status, configId],
  )).rows[0].id as string;
}
const statusOf = async (id: string) =>
  (await owner.query('SELECT status,pause_reason FROM broadcasts WHERE id=$1', [id])).rows[0] as { status: string; pause_reason: string | null };

describe.skipIf(!ownerUrl || !workerUrl)('safe sending at volume on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const name = (await owner.query('SELECT current_database() AS name')).rows[0].name;
    const workerName = await getWorkerPrisma().$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    if (!/test/i.test(name) || workerName[0].name !== name) throw new Error('Requires isolated matching test database URLs');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Safe sending test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, adminA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Safe A',$2),($3,'Safe B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($4,$5,'owner')", [accountA, ownerA, adminA, accountB, ownerB]);
    const insert = async (accountId: string, userId: string, phone: string, waba: string, tier: string | null) => (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id,messaging_limit_tier)
       VALUES($1,$2,$3,$4,'connected','Sales line',$5,$6) RETURNING id`, [accountId, userId, phone, encrypt('test-only-token'), waba, tier],
    )).rows[0].id as string;
    numberA1 = await insert(accountA, ownerA, `81${seed}`, `waba-1-${seed}`, 'TIER_250');
    numberA2 = await insert(accountA, ownerA, `82${seed}`, `waba-1-${seed}`, null);
    numberA3 = await insert(accountA, ownerA, `83${seed}`, `waba-2-${seed}`, null);
    await insert(accountB, ownerB, `84${seed}`, `waba-3-${seed}`, null);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('spaces concurrent senders on one number one interval apart, across connections', async () => {
    const interval = 200;
    const phone = `pace-${seed}`;
    // Two "workers" racing ten reservations each on the same number.
    const race = () => Promise.all(Array.from({ length: 10 }, () => reserveBulkSendSlot(accountA, phone, interval)));
    const started = Date.now();
    const waits = (await Promise.all([race(), race()])).flat();
    const elapsed = Date.now() - started;
    // Each slot is reserved relative to the database clock; over 20 sends the last waits ~19 intervals.
    const slots = waits.map((w) => w).sort((a, b) => a - b);
    expect(slots[0]).toBeLessThanOrEqual(interval);
    expect(slots[slots.length - 1]).toBeGreaterThanOrEqual(18 * interval - elapsed);
    // No two senders share a slot: consecutive slots are at least ~one interval apart.
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(interval - elapsed);
    const [row] = (await owner.query('SELECT next_at FROM whatsapp_send_pacing WHERE account_id=$1 AND phone_number_id=$2', [accountA, phone])).rows;
    expect(new Date(row.next_at).getTime() - started).toBeGreaterThanOrEqual(19 * interval);
  });

  it('8 workers x 5 reservations on one number: 40 distinct slots, never closer than one interval', async () => {
    const interval = 100;
    const phone = `pace8-${seed}`;
    const started = Date.now();
    const waits = (await Promise.all(Array.from({ length: 8 }, async () => {
      const mine: number[] = [];
      for (let i = 0; i < 5; i++) mine.push(await reserveBulkSendSlot(accountA, phone, interval));
      return mine;
    }))).flat();
    const elapsed = Date.now() - started;
    expect(waits).toHaveLength(40);
    const slots = [...waits].sort((a, b) => a - b);
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(interval - elapsed);
    const [row] = (await owner.query('SELECT next_at FROM whatsapp_send_pacing WHERE account_id=$1 AND phone_number_id=$2', [accountA, phone])).rows;
    expect(new Date(row.next_at).getTime() - started).toBeGreaterThanOrEqual(39 * interval);
  });

  it('a phone-app (coexistence) number is never paced faster than 20 per second; the same id elsewhere is not slowed', async () => {
    const phone = `83${seed}`;
    await owner.query('UPDATE whatsapp_config SET coexistence_onboarded_at = now() WHERE id = $1', [numberA3]);
    try {
      const nextAt = async (accountId: string) => new Date((await owner.query(
        'SELECT next_at FROM whatsapp_send_pacing WHERE account_id=$1 AND phone_number_id=$2', [accountId, phone])).rows[0].next_at).getTime();
      let started = Date.now();
      // 12 ms = 80 per second asked for; the database raises it to 50 ms for this number.
      const capped = await Promise.all(Array.from({ length: 10 }, () => reserveBulkSendSlot(accountA, phone, 12)));
      expect(capped).toHaveLength(10);
      expect(await nextAt(accountA) - started).toBeGreaterThanOrEqual(9 * 50);
      // Workspace B has no coexistence number with this id: its own row keeps the asked interval.
      started = Date.now();
      await Promise.all(Array.from({ length: 10 }, () => reserveBulkSendSlot(accountB, phone, 12)));
      expect(await nextAt(accountB) - started).toBeLessThan(9 * 50);
    } finally {
      await owner.query('UPDATE whatsapp_config SET coexistence_onboarded_at = NULL WHERE id = $1', [numberA3]);
    }
  });

  it('keeps each workspace on its own pacing row (another workspace never waits behind it)', async () => {
    const phone = `shared-${seed}`;
    await Promise.all(Array.from({ length: 5 }, () => reserveBulkSendSlot(accountA, phone, 1000)));
    expect(await reserveBulkSendSlot(accountB, phone, 1000)).toBe(0);
    // The worker in workspace B cannot see A's row.
    const seen = await worker(accountB, (tx) => tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM whatsapp_send_pacing WHERE account_id=${accountA}::uuid`);
    expect(seen[0].n).toBe(0);
  });

  it('131048 pauses every sending campaign on that number only, with the reason, and alerts owners and admins once', async () => {
    const refused = await campaign(numberA1), sibling = await campaign(numberA1), otherNumber = await campaign(numberA2);
    const draft = await campaign(numberA1, 'draft');
    const paused = await worker(accountA, (tx) => haltCampaigns(tx, accountA, { broadcastId: refused, reason: 'spam_limit' }));
    expect(paused.sort()).toEqual([refused, sibling].sort());
    expect(await statusOf(refused)).toEqual({ status: 'paused', pause_reason: 'spam_limit' });
    expect(await statusOf(otherNumber)).toEqual({ status: 'sending', pause_reason: null });
    expect((await statusOf(draft)).status).toBe('draft');
    const audits = (await owner.query("SELECT resource_id FROM audit_logs WHERE account_id=$1 AND action='campaigns.paused_by_meta'", [accountA])).rows;
    expect(audits.map((r) => r.resource_id).sort()).toEqual([refused, sibling].sort());
    const alerts = (await owner.query("SELECT user_id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'campaign-halt:spam_limit:%'", [accountA])).rows;
    expect(alerts.map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    // A second refusal from an in-flight send changes nothing and alerts nobody again.
    expect(await worker(accountA, (tx) => haltCampaigns(tx, accountA, { broadcastId: refused, reason: 'spam_limit' }))).toEqual([]);
    expect((await owner.query("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'campaign-halt:spam_limit:%'", [accountA])).rows[0].n).toBe(2);
  });

  it("131042 pauses campaigns on every number of the WABA and shows the payment problem on those numbers", async () => {
    const refused = await campaign(numberA1), sameWaba = await campaign(numberA2), otherWaba = await campaign(numberA3);
    await worker(accountA, (tx) => haltCampaigns(tx, accountA, { broadcastId: refused, reason: 'payment_issue' }));
    expect(await statusOf(refused)).toEqual({ status: 'paused', pause_reason: 'payment_issue' });
    expect(await statusOf(sameWaba)).toEqual({ status: 'paused', pause_reason: 'payment_issue' });
    expect((await statusOf(otherWaba)).status).toBe('sending');
    const flags = (await owner.query('SELECT id,meta_account_event,meta_account_until > now() AS live FROM whatsapp_config WHERE account_id=$1 ORDER BY id', [accountA])).rows;
    const byId = Object.fromEntries(flags.map((r) => [r.id, r]));
    expect(byId[numberA1]).toMatchObject({ meta_account_event: 'PAYMENT_ISSUE', live: true });
    expect(byId[numberA2]).toMatchObject({ meta_account_event: 'PAYMENT_ISSUE', live: true });
    expect(byId[numberA3].meta_account_event).toBeNull();
    await owner.query("UPDATE whatsapp_config SET meta_account_event=NULL,meta_account_until=NULL WHERE account_id=$1", [accountA]);
  });

  it('a paused template pauses every sending campaign that uses it, and nothing else', async () => {
    const a = await campaign(numberA1, 'sending', 'flash'), b = await campaign(numberA3, 'sending', 'flash');
    const other = await campaign(numberA1, 'sending', 'welcome');
    await worker(accountA, (tx) => haltCampaigns(tx, accountA, { reason: 'template_unavailable', templateName: 'flash', templateLanguage: 'en_US' }));
    expect((await statusOf(a)).pause_reason).toBe('template_unavailable');
    expect((await statusOf(b)).pause_reason).toBe('template_unavailable');
    expect((await statusOf(other)).status).toBe('sending');
  });

  it("applies refusals that arrive later in a failed status webhook: final for the person, or a pause", async () => {
    const id = await campaign(numberA2);
    const wamid = (n: number) => `wamid.safe-${seed}-${n}`;
    for (const n of [1, 2])
      await owner.query("INSERT INTO broadcast_recipients(account_id,broadcast_id,whatsapp_message_id,status) VALUES($1,$2,$3,'sent')", [accountA, id, wamid(n)]);
    const at = String(Math.floor(Date.now() / 1000));
    await applyProviderStatus(accountA, { id: wamid(1), status: 'failed', timestamp: at, errors: [{ code: 131049, title: 'Not delivered' }] });
    const [first] = (await owner.query('SELECT status,error_code FROM broadcast_recipients WHERE whatsapp_message_id=$1', [wamid(1)])).rows;
    expect(first).toEqual({ status: 'failed', error_code: 131049 });
    // A final refusal for one person never pauses the campaign.
    expect((await statusOf(id)).status).toBe('sending');
    await applyProviderStatus(accountA, { id: wamid(2), status: 'failed', timestamp: at, errors: [{ code: 131048, title: 'Spam rate limit hit' }] });
    expect(await statusOf(id)).toEqual({ status: 'paused', pause_reason: 'spam_limit' });
  });

  it("reports the number's daily limit and the people it reached from campaigns in the last day", async () => {
    const sent = await campaign(numberA1, 'sent');
    const contacts = (await owner.query(
      `INSERT INTO contacts(account_id,user_id,name,phone) SELECT $1,$2,'C'||g,'1415' || $3 || g FROM generate_series(1,3) g RETURNING id`,
      [accountA, ownerA, seed.slice(-5)],
    )).rows.map((r) => r.id as string);
    for (const contactId of contacts)
      await owner.query("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at) VALUES($1,$2,$3,'sent',now())", [accountA, sent, contactId]);
    const limit = await worker(accountA, (tx) => numberDailyLimit(tx, accountA, numberA1));
    expect(limit).toEqual({ perDay: 250, sentLast24h: 3 });
    // Unknown tier: no warning.
    expect(await worker(accountA, (tx) => numberDailyLimit(tx, accountA, numberA2))).toBeNull();
  });
});
