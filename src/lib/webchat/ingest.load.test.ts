// V1.2 website chat, wave 2: a burst of visitors writing at once. Opt-in and local-only:
// RUN_WEBCHAT_LOAD_TEST=1 (or RUN_LOAD_TESTS=1) node scripts/test-db-local.cjs run webchat/ingest.load
// Fifty visitors each send four messages concurrently (two of them repeats): every visitor ends with
// one contact, one conversation and exactly two messages, one job per message, and p95 stays sane.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { ingestWebchatMessage, openSession } from './ingest';
import { parsePageUrl } from './page-url';
import { visitorTokenHash } from './visitor-token';

const enabled = (process.env.RUN_WEBCHAT_LOAD_TEST === '1' || process.env.RUN_LOAD_TESTS === '1') && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const VISITORS = 50;
// 200 writes queue on the worker pool at once, so this is a ceiling against lock pile-ups, not a latency target.
const TARGET_P95_MS = 5000;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture | undefined;

beforeAll(async () => {
  if (!enabled) return;
  ({ a } = await createTenantPair({ label: 'webchat-load' }));
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat load test', 'ops@bodhinox.test')`, [a.accountId]);
}, 120_000);

afterAll(async () => {
  if (enabled && a) {
    await q('DELETE FROM jobs WHERE tenant_id=$1', [a.accountId]).catch(() => undefined);
    await cleanupTenants([a.accountId]);
    await closeFixture();
  }
  await disconnectDatabases();
}, 120_000);

it.skipIf(!enabled)('[OPS-02] 50 concurrent visitors, 4 sends each with repeats: one chat each, no duplicates', async () => {
  const [{ id: widgetId }] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
    [a!.accountId, 'Load', `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]);
  const w = { accountId: a!.accountId, widgetId };
  const page = parsePageUrl('https://shop.example.com/')!;
  const tokens = await Promise.all(Array.from({ length: VISITORS }, async () =>
    visitorTokenHash((await openSession({ ...w, tokenHash: null, page, referrerHost: null })).visitorToken!)));
  const timings: number[] = [];
  await Promise.all(tokens.flatMap((tokenHash) => {
    const ids = [randomUUID(), randomUUID()];
    return [...ids, ...ids].map(async (clientMessageId, i) => {
      const started = performance.now();
      await ingestWebchatMessage({ ...w, tokenHash, clientMessageId, text: `load ${i}` });
      timings.push(performance.now() - started);
    });
  }));
  const counts = await q<{ contacts: number; conversations: number; messages: number; jobs: number }>(`
    SELECT count(DISTINCT v.contact_id)::int AS contacts, count(DISTINCT c.id)::int AS conversations, count(m.id)::int AS messages,
      (SELECT count(*)::int FROM jobs j WHERE j.tenant_id=$1 AND j.type='inbound.actions') AS jobs
    FROM web_visitors v JOIN conversations c ON c.contact_id=v.contact_id AND c.web_widget_id=v.web_widget_id
    JOIN messages m ON m.conversation_id=c.id WHERE v.web_widget_id=$2`, [a!.accountId, widgetId]);
  expect(counts[0]).toEqual({ contacts: VISITORS, conversations: VISITORS, messages: VISITORS * 2, jobs: VISITORS * 2 });
  timings.sort((x, y) => x - y);
  expect(timings[Math.floor(timings.length * 0.95)]).toBeLessThan(TARGET_P95_MS);
}, 300_000);
