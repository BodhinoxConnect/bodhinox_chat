// v1.5-i: a burst of replayed AI reply jobs on website chats. Opt-in and local-only:
// RUN_WEBCHAT_LOAD_TEST=1 (or RUN_LOAD_TESTS=1) npx vitest run --maxWorkers=1 src/lib/webchat/ai-reply.load.test.ts
// 50 visitor chats, each with 3 AI replies stored 4 times at once (600 stores, three quarters of them replays).
// Asserts: exactly one bot message per key, no store fails, and the p95 of one store (queueing included) stays under 8 s.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { sendWebchatAiReply } from '@/lib/ai/webchat-send';
import { ingestWebchatMessage, openSession } from './ingest';
import { parsePageUrl } from './page-url';
import { visitorTokenHash } from './visitor-token';

const enabled = (process.env.RUN_WEBCHAT_LOAD_TEST === '1' || process.env.RUN_LOAD_TESTS === '1') && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const CHATS = 50;
const REPLIES = 3;
const COPIES = 4;
// All 600 stores start at once and queue for the worker pool's connections: measured p95 about 2.6 s locally.
const P95_MS = 8_000;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture | undefined;

beforeAll(async () => {
  if (!enabled) return;
  process.env.WEBCHAT_ENABLED = 'true';
  ({ a } = await createTenantPair({ label: 'webchat-ai-load' }));
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat ai load test', 'ops@bodhinox.test')`, [a.accountId]);
}, 120_000);

afterAll(async () => {
  if (enabled && a) {
    delete process.env.WEBCHAT_ENABLED;
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]).catch(() => undefined);
    await cleanupTenants([a.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 120_000);

it.skipIf(!enabled)('[OPS-02] 600 concurrent AI reply stores, three quarters replays: one message per key, none fails', async () => {
  const [{ id: widgetId }] = await q<{ id: string }>(
    `INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,'{"ai_replies":true}'::jsonb) RETURNING id`,
    [a!.accountId, 'AI load', `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]);
  const w = { accountId: a!.accountId, widgetId };
  const page = parsePageUrl('https://shop.example.com/')!;
  for (let i = 0; i < CHATS; i += 1) {
    const tokenHash = visitorTokenHash((await openSession({ ...w, tokenHash: null, page, referrerHost: null })).visitorToken!);
    await ingestWebchatMessage({ ...w, tokenHash, clientMessageId: randomUUID(), text: 'hello' });
  }
  const chats = await q<{ id: string; contact_id: string }>('SELECT id, contact_id FROM conversations WHERE web_widget_id=$1', [widgetId]);
  expect(chats).toHaveLength(CHATS);
  const timings: number[] = [];
  const stores = chats.flatMap((c) => Array.from({ length: REPLIES * COPIES }, (_, i) => ({
    accountId: a!.accountId, conversationId: c.id, contactId: c.contact_id, text: `answer ${i % REPLIES}`, key: `ai:wc_${c.id}_${i % REPLIES}`,
  }))).sort(() => Math.random() - 0.5);
  const settled = await Promise.allSettled(stores.map(async (input) => {
    const started = performance.now();
    const result = await sendWebchatAiReply(input);
    timings.push(performance.now() - started);
    return result;
  }));
  const rejected = settled.filter((r) => r.status === 'rejected');
  const sent = settled.filter((r) => r.status === 'fulfilled' && r.value === 'sent');
  const [counts] = await q<{ rows: number; keys: number }>(
    "SELECT count(*)::int AS rows, count(DISTINCT message_id)::int AS keys FROM messages WHERE account_id=$1 AND sender_type='bot'", [a!.accountId]);
  timings.sort((x, y) => x - y);
  const p95 = Math.round(timings[Math.floor(timings.length * 0.95)] ?? 0);
  console.info('[webchat ai load]', { stores: settled.length, rejected: rejected.length, p95Ms: p95 });
  expect(rejected).toHaveLength(0);
  expect(sent).toHaveLength(CHATS * REPLIES);
  expect(counts).toEqual({ rows: CHATS * REPLIES, keys: CHATS * REPLIES });
  expect(p95).toBeLessThan(P95_MS);
}, 300_000);
