// Unroutable WhatsApp webhooks on PostgreSQL: a signed entry no workspace takes is
// recorded once and counted on repeats, keeps Meta ids and enum names only (free
// text and customer content never reach the table), shows in the platform
// console's read, and no tenant role can read or write the table or call its
// functions. processWebhook records an entry for a WABA no workspace holds.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { platformUnroutableWebhooks } from '@/lib/platform/db';
import { recordUnroutableWebhook } from '@/lib/repositories/routing';
import { processWebhook } from './process-webhook';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const seed = String(Date.now()).slice(-9);
const waba = `81${seed}`, otherWaba = `82${seed}`, phone = `83${seed}`;
let owner: pg.Client;
const rows = async (entryId: string) =>
  (await owner.query('SELECT field, entry_id, phone_number_id, event, reason, hits FROM whatsapp_unroutable_webhooks WHERE entry_id=$1 ORDER BY field, event', [entryId])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('unroutable WhatsApp webhooks on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM whatsapp_unroutable_webhooks WHERE entry_id=ANY($1::text[])', [[waba, otherWaba]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('records an entry once and counts repeats', async () => {
    await recordUnroutableWebhook({ field: 'account_update', entryId: waba, event: 'PARTNER_ADDED', reason: 'no_workspace' });
    await recordUnroutableWebhook({ field: 'account_update', entryId: waba, event: 'PARTNER_ADDED', reason: 'no_workspace' });
    await recordUnroutableWebhook({ field: 'account_update', entryId: waba, event: 'PARTNER_ADDED', reason: 'no_workspace' });
    expect(await rows(waba)).toEqual([{ field: 'account_update', entry_id: waba, phone_number_id: '', event: 'PARTNER_ADDED', reason: 'no_workspace', hits: 3 }]);
  });

  it('keeps no free text: anything that is not a Meta id or enum is blanked', async () => {
    await recordUnroutableWebhook({ field: 'Hello +91 98765 43210', entryId: otherWaba, phoneNumberId: '+91 98765 43210', event: 'Your order is ready', reason: 'unhandled' });
    const [row] = await rows(otherWaba);
    expect(row).toMatchObject({ field: 'unknown', phone_number_id: '', event: '', reason: 'unhandled' });
    const raw = JSON.stringify((await owner.query('SELECT * FROM whatsapp_unroutable_webhooks WHERE entry_id=$1', [otherWaba])).rows);
    for (const text of ['98765', 'order', 'Hello']) expect(raw).not.toContain(text);
  });

  it('records a delivery for a WABA no workspace holds, without its message content', async () => {
    await processWebhook({ entry: [
      { id: waba, time: 1_765_000_000, changes: [{ field: 'security', value: { display_phone_number: '15550783881', event: 'PIN_CHANGED' } }] },
      { id: waba, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: phone },
        messages: [{ id: 'wamid.x', from: '919876543210', timestamp: '1', type: 'text', text: { body: 'secret customer text' } }] } }] },
    ] } as never);
    const recorded = await rows(waba);
    expect(recorded).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'messages', phone_number_id: phone, event: '', reason: 'no_workspace', hits: 1 }),
      expect.objectContaining({ field: 'security', phone_number_id: '', event: 'PIN_CHANGED', reason: 'no_workspace', hits: 1 }),
    ]));
    expect(JSON.stringify(recorded)).not.toMatch(/secret customer text|919876543210|15550783881/);
  });

  it('shows in the platform console read', async () => {
    const listed = await platformUnroutableWebhooks();
    expect(listed.find((row) => row.entryId === waba && row.event === 'PARTNER_ADDED')).toMatchObject({ field: 'account_update', reason: 'no_workspace', hits: 3 });
  });

  it('no tenant role can read or write the table or call its functions; the worker only records', async () => {
    const app = getPrisma();
    await expect(app.$queryRaw`SELECT 1 FROM whatsapp_unroutable_webhooks LIMIT 1`).rejects.toThrow(/permission denied/i);
    await expect(app.$queryRaw`SELECT * FROM crm_platform_unroutable_webhooks()`).rejects.toThrow(/permission denied/i);
    await expect(app.$queryRaw`SELECT crm_record_unroutable_webhook('x','1','','','unhandled')`).rejects.toThrow(/permission denied/i);
    const auth = new pg.Client({ connectionString: authUrl });
    await auth.connect();
    try {
      await expect(auth.query('SELECT 1 FROM whatsapp_unroutable_webhooks LIMIT 1')).rejects.toThrow(/permission denied/i);
      await expect(auth.query('SELECT * FROM crm_platform_unroutable_webhooks()')).rejects.toThrow(/permission denied/i);
    } finally {
      await auth.end();
    }
    const worker = getWorkerPrisma();
    await expect(worker.$queryRaw`SELECT 1 FROM whatsapp_unroutable_webhooks LIMIT 1`).rejects.toThrow(/permission denied/i);
    await expect(worker.$queryRaw`SELECT * FROM crm_platform_unroutable_webhooks()`).rejects.toThrow(/permission denied/i);
    // The WABA ownership probe is the worker's only (no tenant role learns who holds a WABA).
    await expect(app.$queryRaw`SELECT crm_waba_held_elsewhere(${waba}, ${randomUUID()}::uuid)`).rejects.toThrow(/permission denied/i);
  });
});
