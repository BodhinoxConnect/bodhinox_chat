import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { loadPublicShopTx, loadShopGate } from './public-shop';

// The public shop shows its dates in the time zone of the workspace that owns it: the zone is read inside
// that shop's own tenant lookup, only the IANA name reaches the page, and another workspace's zone is never used.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const ny = randomUUID(), tokyo = randomUUID(), unset = randomUUID(), owner = randomUUID();
const handle = (id: string) => `tz-${id.slice(0, 8)}`;
let db: pg.Client;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('public shop time zone on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const ids = [ny, tokyo, unset];
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'TZ shop','test-only-hash')", [owner, `${owner}@example.invalid`]);
    for (const id of ids) {
      await db.query('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [id, `TZ ${id.slice(0, 4)}`, owner]);
      await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await db.query("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [id]);
      await db.query("INSERT INTO shop_storefronts(account_id,handle,published,template,theme) VALUES($1,$2,true,'wellness','{}'::jsonb)", [id, handle(id)]);
    }
    await db.query("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'America/New_York'),($2,'Asia/Tokyo')", [ny, tokyo]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[ny, tokyo, unset]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it("gives each public shop its own workspace's zone, and India time when the workspace never chose one", async () => {
    const zoneOf = async (id: string) => {
      const gate = await loadShopGate(handle(id));
      expect(gate?.state).toBe('open');
      return gate!.shop.timeZone;
    };
    expect(await zoneOf(ny)).toBe('America/New_York');
    expect(await zoneOf(tokyo)).toBe('Asia/Tokyo');
    expect(await zoneOf(unset)).toBe('Asia/Kolkata');
  });

  it("never reads another workspace's zone inside a shop's tenant", async () => {
    // Inside the Tokyo shop's tenant the New York row is invisible (RLS): its zone is Tokyo, and a workspace
    // without a row of its own falls back to India time rather than to any other workspace's setting.
    const inTenant = (id: string) => withTenant({ accountId: id, role: 'owner' }, (tx) => loadPublicShopTx(tx, id), getWorkerPrisma());
    expect((await inTenant(tokyo))?.timeZone).toBe('Asia/Tokyo');
    expect((await inTenant(unset))?.timeZone).toBe('Asia/Kolkata');
    const leaked = await withTenant({ accountId: unset, role: 'owner' }, (tx) =>
      tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM workspace_inbox_settings`, getWorkerPrisma());
    expect(leaked[0].n).toBe(0);
  });

  it('exposes only the zone name on the shop, nothing else from the settings row', async () => {
    const shop = (await loadShopGate(handle(ny)))!.shop as unknown as Record<string, unknown>;
    for (const key of ['working_hours', 'away_message', 'settings', 'timezone']) expect(shop).not.toHaveProperty(key);
    expect(typeof shop.timeZone).toBe('string');
  });
});
