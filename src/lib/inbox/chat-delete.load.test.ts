// A01 225 on a large workspace: clearing a chat of 200 pictures while the workspace holds many card and button messages.
// The pictures of those messages are read once per pass, not once per file. Disposable test database only.
// CHAT_DELETE_LOAD_ROWS=200000 repeats the size of the review.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ removed: [] as string[] }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  storageConfigured: () => true,
  removeMedia: async (_scope: unknown, _bucket: string, key: string) => { h.removed.push(key); },
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { CHAT_DELETE_JOB, requestChatDelete, runChatDelete } from './chat-delete-job';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ROWS = Number(process.env.CHAT_DELETE_LOAD_ROWS) || 20_000;
const FILES = 200;
const A = randomUUID(), admin = randomUUID();
let owner: pg.Client;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await owner.connect();
  if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
  await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$1::uuid::text || '@example.invalid','Load','test-only-hash')", [admin]);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Erase load',$2)", [A, admin]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, admin]);
}, 60_000);

afterAll(async () => {
  if (owner) {
    await q('DELETE FROM jobs WHERE tenant_id=$1', [A]).catch(() => undefined);
    // Without the row triggers: deleting this many messages one by one says nothing about the feature.
    await q('SET session_replication_role=replica').catch(() => undefined);
    for (const table of ['messages', 'outbox_events', 'conversations']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [A]).catch(() => undefined);
    await q('SET session_replication_role=origin').catch(() => undefined);
    await q('DELETE FROM accounts WHERE id=$1', [A]).catch(() => undefined);
    await q('DELETE FROM auth_users WHERE id=$1', [admin]).catch(() => undefined);
    await owner.end();
  }
  await disconnectDatabases();
}, 120_000);

it(`clears 200 pictures beside ${ROWS} card messages`, { timeout: 240_000 }, async () => {
  const chat = async (phone: string) => {
    const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Load') RETURNING id", [A, admin, phone])).rows[0].id;
    return (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [A, admin, contact])).rows[0].id as string;
  };
  const target = await chat('919800000001'), other = await chat('919800000002');
  await q('SET session_replication_role=replica');
  // Every tenth card holds a stored picture; the last one of them is a picture of the chat being cleared.
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,interactive_payload,created_at)
    SELECT $1::uuid,$2::uuid,'bot','interactive',jsonb_build_object('type','button','body',jsonb_build_object('text',repeat('Choose one of these answers. ',20)),
      'header',jsonb_build_object('image',jsonb_build_object('link',CASE WHEN n % 10 = 0
        THEN '/api/media/object?bucket=chat-media&key=account-' || $1 || '%2F' || CASE WHEN n = $3 THEN 'pic-200.png' ELSE 'card-' || n || '.png' END
        ELSE 'https://example.invalid/' || n || '.png' END))), now() - interval '2 days' FROM generate_series(1,$3::int) n`, [A, other, ROWS]);
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url,created_at)
    SELECT $1::uuid,$2::uuid,'agent','image','/api/media/object?bucket=chat-media&key=account-' || $1 || '%2Fpic-' || n || '.png', now() - interval '1 day' FROM generate_series(1,$3::int) n`, [A, target, FILES]);
  await q('SET session_replication_role=origin');
  await q('ANALYZE messages');
  await requestChatDelete({ accountId: A, userId: admin, role: 'owner' }, target, 'clear');
  const job = (await q("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type=$2", [A, CHAT_DELETE_JOB])).rows[0];
  const started = Date.now();
  expect(await runChatDelete(A, job.payload, job.id)).toBe('cleared');
  const ms = Date.now() - started;
  console.info(`[load] ${ROWS} card messages, ${FILES} files: ${ms} ms`);
  expect(h.removed).toHaveLength(FILES - 1);
  expect(h.removed).not.toContain(`account-${A}/pic-200.png`);
  expect(ms).toBeLessThan(45_000);
});
