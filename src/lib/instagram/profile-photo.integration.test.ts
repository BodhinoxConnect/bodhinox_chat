import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { asWorker } from './connection';
import { PHOTO_REFRESH_BATCH, queuePhotoRefresh, scheduleInstagramPhotoRefresh, storeProfilePhoto } from './profile-photo';

// Instagram profile photos against real rows, as the constrained worker role under RLS: which photos may be replaced,
// and which customers the hourly refresh queues.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const digits = () => String(Math.floor(Math.random() * 9e15) + 1e15);
const DAY = 86_400;
const link = (name: string, secondsFromNow?: number) => `https://scontent-bom1-1.cdninstagram.com/v/${name}.jpg?stp=dst${
  secondsFromNow === undefined ? '' : `&oe=${(Math.floor(Date.now() / 1000) + secondsFromNow).toString(16).toUpperCase()}`}&_nc_sid=1`;
let owner: pg.Client;
let igA = '', igADead = '', igB = '';

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram profile photos on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const worker = await getWorkerPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(worker[0].name) || worker[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await getPrisma().$queryRaw`SELECT 1`;
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG photo test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'IG photo A',$2),($3,'IG photo B',$4)", [accountA, userA, accountB, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, userA, accountB, userB]);
    const ig = (account: string, user: string, status = 'active') => owner.query<{ id: string }>(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id,status)
       VALUES($1,$2,'photo_test','enc-test-only-token',$3,$4) RETURNING id`, [account, digits(), user, status]).then((r) => r.rows[0].id);
    igA = await ig(accountA, userA);
    igADead = await ig(accountA, userA, 'token_invalid');
    igB = await ig(accountB, userB);
  });

  beforeEach(async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    vi.stubEnv('INSTAGRAM_PROFILE_PHOTOS_ENABLED', 'true');
    vi.stubEnv('INSTAGRAM_APP_ID', '1234567890');
    vi.stubEnv('INSTAGRAM_APP_SECRET', 'test-only-secret');
    vi.stubEnv('INSTAGRAM_WEBHOOK_VERIFY_TOKEN', 'test-only-verify');
    vi.stubEnv('APP_URL', 'https://app.example.invalid');
    await owner.query('DELETE FROM contacts WHERE account_id = ANY($1::uuid[])', [[accountA, accountB]]);
    await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  const contact = (avatar: string | null, account = accountA) => owner.query<{ id: string }>(
    `INSERT INTO contacts(account_id,user_id,name,phone,avatar_url,updated_at) VALUES($1,$2,'Photo test','',$3,'2026-01-01T00:00:00Z') RETURNING id`,
    [account, account === accountA ? userA : userB, avatar]).then((r) => r.rows[0].id);
  const stored = async (id: string) => (await owner.query<{ avatar_url: string | null; updated_at: Date }>(
    'SELECT avatar_url, updated_at FROM contacts WHERE id=$1', [id])).rows[0];
  /** An Instagram customer whose name is already known, last active `daysAgo`. Returns the identity id. */
  const customer = async (avatar: string | null, daysAgo = 1, igId = igA, account = accountA) => {
    const id = await contact(avatar, account);
    await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id,last_message_at)
      VALUES($1,$2,$3,'instagram',$4,now()-make_interval(days => $5::int))`, [account, account === accountA ? userA : userB, id, igId, daysAgo]);
    return (await owner.query<{ id: string }>(`INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id,username)
      VALUES($1,$2,$3,$4,'known') RETURNING id`, [account, id, igId, digits()])).rows[0].id;
  };
  const jobs = async (account = accountA) => (await owner.query<{ payload: Record<string, unknown>; dedupe_key: string; max_attempts: number }>(
    "SELECT payload,dedupe_key,max_attempts FROM jobs WHERE type='instagram.profile_fetch' AND tenant_id=$1", [account])).rows;
  const queue = (now?: Date) => asWorker(accountA, (tx) => queuePhotoRefresh(tx, accountA, now));

  it('sets a missing photo and replaces an Instagram one that expired, is about to, or does not say when', async () => {
    const fresh = link('new', 4 * DAY);
    for (const before of [null, link('expired', -DAY), link('soon', 3600), link('silent'), 'https://scontent.xx.fbcdn.net/p.jpg']) {
      const id = await contact(before);
      await storeProfilePhoto(accountA, id, fresh);
      expect((await stored(id)).avatar_url).toBe(fresh);
    }
  });

  it('leaves an Instagram photo that is still good, and the contact row, untouched', async () => {
    const good = link('good', 3 * DAY);
    const id = await contact(good);
    await storeProfilePhoto(accountA, id, link('new', 4 * DAY));
    expect(await stored(id)).toEqual({ avatar_url: good, updated_at: new Date('2026-01-01T00:00:00Z') });
  });

  it('never replaces a photo that did not come from Instagram', async () => {
    for (const other of ['https://pps.whatsapp.net/v/p.jpg?oe=60000000', 'https://cdninstagram.com.evil.example/p.jpg', '/uploads/me.jpg', '']) {
      const id = await contact(other);
      await storeProfilePhoto(accountA, id, link('new', 4 * DAY));
      expect((await stored(id)).avatar_url).toBe(other);
    }
  });

  it('never touches another account, and writes nothing while the switch is off', async () => {
    const foreign = await contact(null, accountB), own = await contact(null);
    await storeProfilePhoto(accountA, foreign, link('new', 4 * DAY));
    vi.stubEnv('INSTAGRAM_PROFILE_PHOTOS_ENABLED', '');
    await storeProfilePhoto(accountA, own, link('new', 4 * DAY));
    expect((await stored(foreign)).avatar_url).toBeNull();
    expect((await stored(own)).avatar_url).toBeNull();
  });

  it('queues existing customers whose photo is missing or running out, once, and nobody else', async () => {
    const missing = await customer(null);
    const soon = await customer(link('soon', 3600));
    const longExpired = await customer(link('old', -10 * DAY));
    const silent = await customer(link('silent'));
    await customer(link('good', 3 * DAY));
    await customer('https://example.com/me.jpg');
    await customer(null, 31);
    await customer(null, 1, igADead);
    await customer(null, 1, igB, accountB);
    expect(await queue()).toBe(4);
    const queued = await jobs();
    expect(new Set(queued.map((j) => j.payload.identityId))).toEqual(new Set([missing, soon, longExpired, silent]));
    expect(queued[0].payload).toEqual({ accountId: accountA, identityId: expect.any(String), photo: true });
    expect(queued.every((j) => j.max_attempts === 2)).toBe(true);
    expect(await jobs(accountB)).toEqual([]);
    expect(await queue()).toBe(0);
    // Finished without a photo (none, or no consent): only a link that just ran out is tried again the next day.
    await owner.query("UPDATE jobs SET status='done' WHERE tenant_id=$1", [accountA]);
    const key = (id: string) => queued.find((j) => j.payload.identityId === id)!.dedupe_key;
    expect(key(soon)).toMatch(/:d\d+$/);
    for (const id of [missing, longExpired, silent]) expect(key(id)).toMatch(/:w\d+$/);
    // Same week, the next day.
    const week = Number(key(missing).split(':w')[1]);
    await owner.query('DELETE FROM jobs WHERE tenant_id=$1', [accountA]);
    const monday = new Date(week * 7 * DAY * 1000 + 3600_000);
    await owner.query('UPDATE conversations SET last_message_at=$2 WHERE account_id=$1 AND instagram_account_id=$3', [accountA, monday, igA]);
    await owner.query('UPDATE contacts SET avatar_url=NULL WHERE account_id=$1', [accountA]);
    const first = await queue(monday);
    expect(first).toBeGreaterThan(0);
    expect(await queue(new Date(monday.getTime() + DAY * 1000))).toBe(0);
    expect(await queue(new Date(monday.getTime() + 7 * DAY * 1000))).toBe(first);
  });

  it('caps a batch, newest chats first, and the next one goes on behind customers already tried', async () => {
    await owner.query(`WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone)
        SELECT $1,$2,'Batch','' FROM generate_series(1,$4::int) RETURNING id),
      n AS (SELECT id, row_number() OVER () AS n FROM c),
      i AS (INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id)
        SELECT $1, id, $3, (1000000 + n)::text FROM n)
      INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id,last_message_at)
        SELECT $1,$2,id,'instagram',$3,now()-make_interval(mins => n::int) FROM n`, [accountA, userA, igA, PHOTO_REFRESH_BATCH + 5]);
    expect(await queue()).toBe(PHOTO_REFRESH_BATCH);
    const oldest = await owner.query(`SELECT max(i.external_id::int) AS n FROM jobs j JOIN contact_channel_identities i ON i.id=(j.payload->>'identityId')::uuid
      WHERE j.tenant_id=$1`, [accountA]);
    expect(oldest.rows[0].n).toBe(1000000 + PHOTO_REFRESH_BATCH);
    expect(await queue()).toBe(5);
    expect(await queue()).toBe(0);
  });

  it('the hourly pass reaches every workspace, and does nothing while the switch is off', async () => {
    await customer(null);
    await customer(null, 1, igB, accountB);
    vi.stubEnv('INSTAGRAM_PROFILE_PHOTOS_ENABLED', 'false');
    expect(await scheduleInstagramPhotoRefresh(Date.now(), true)).toBe(0);
    expect([...await jobs(), ...await jobs(accountB)]).toEqual([]);
    vi.stubEnv('INSTAGRAM_PROFILE_PHOTOS_ENABLED', 'true');
    await scheduleInstagramPhotoRefresh(Date.now(), true);
    expect(await jobs()).toHaveLength(1);
    expect(await jobs(accountB)).toHaveLength(1);
  });
});
