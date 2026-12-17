// V1.2 website chat, wave 2: a burst of visitors writing at once. Opt-in and local-only:
// RUN_WEBCHAT_LOAD_TEST=1 (or RUN_LOAD_TESTS=1) node scripts/test-db-local.cjs run webchat/ingest.load
// 200 visitors each send two messages, each sent twice, all at once (800 sends, half of them repeats).
// Writes pass the per-process gate (write-gate.ts, 4 at a time); a send that waits past 5 s gets
// WebchatBusy (503 + Retry-After at the route) and is retried like the widget does. Asserts: no send
// fails with anything else (before the gate, this burst failed with P2028, "unable to start a
// transaction in the given time", on the 10-connection worker pool), every visitor ends with one
// contact, one conversation and exactly two messages, one job per message; the p95 of one burst
// attempt stays under the gate's 5 s wait plus its transaction, and the p95 of a send at the gate's
// own concurrency (nothing queued) stays under 500 ms.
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
import { WebchatBusy } from './write-gate';

const enabled = (process.env.RUN_WEBCHAT_LOAD_TEST === '1' || process.env.RUN_LOAD_TESTS === '1') && Boolean(fixtureDatabaseUrls())
  && isLocalDatabaseHost(new URL(process.env.TEST_DATABASE_URL ?? 'postgres://x@invalid/x').hostname);
const VISITORS = 200;
// A burst attempt waits at most 5 s in the gate plus its transaction; measured p95 4.0-4.8 s locally.
const BURST_P95_MS = 6_000;
// One transaction at the gate's own concurrency (4), nothing queued: measured p95 40-60 ms locally.
const STEADY_P95_MS = 500;
const STEADY_SENDS = 100;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

let a: TenantFixture | undefined;
let busy = 0;
const timings: number[] = [];

/** Like the widget: on WebchatBusy (503) wait and send the same request again. */
async function withRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now();
    try {
      const result = await work();
      timings.push(performance.now() - started);
      return result;
    } catch (error) {
      if (!(error instanceof WebchatBusy) || attempt >= 30) throw error;
      busy += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_000)); // the route's Retry-After is 2 s
    }
  }
}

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

it.skipIf(!enabled)('[OPS-02] 200 concurrent visitors, 2 sends each sent twice: one chat each, no duplicates, no failure', async () => {
  const [{ id: widgetId }] = await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id',
    [a!.accountId, 'Load', `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]);
  const w = { accountId: a!.accountId, widgetId };
  const page = parsePageUrl('https://shop.example.com/')!;
  const tokens = await Promise.all(Array.from({ length: VISITORS }, async () =>
    visitorTokenHash((await withRetry(() => openSession({ ...w, tokenHash: null, page, referrerHost: null }))).visitorToken!)));
  timings.length = 0;
  // Shuffled: real visitors' sends interleave (a visitor's own sends serialize on its row lock).
  const sends = tokens.flatMap((tokenHash) => {
    const ids = [randomUUID(), randomUUID()];
    return [...ids, ...ids].map((clientMessageId, i) => ({ tokenHash, clientMessageId, text: `load ${i % 2}` }));
  }).sort(() => Math.random() - 0.5);
  const settled = await Promise.allSettled(sends.map((send) => withRetry(() => ingestWebchatMessage({ ...w, ...send }))));
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  const burstTimings = [...timings].sort((x, y) => x - y);
  // Steady phase: four at a time (the gate size), so nothing queues; one more message per visitor.
  const steady: number[] = [];
  for (let i = 0; i < STEADY_SENDS; i += 4) {
    await Promise.all(tokens.slice(i, i + 4).map(async (tokenHash) => {
      const started = performance.now();
      await ingestWebchatMessage({ ...w, tokenHash, clientMessageId: randomUUID(), text: 'steady' });
      steady.push(performance.now() - started);
    }));
  }
  steady.sort((x, y) => x - y);
  const first = rejected[0]?.reason as { name?: string; code?: string } | undefined;
  const firstError = first ? `${first.name ?? 'Error'} ${first.code ?? ''}` : '';
  const counts = await q<{ contacts: number; conversations: number; messages: number; jobs: number }>(`
    SELECT count(DISTINCT v.contact_id)::int AS contacts, count(DISTINCT c.id)::int AS conversations, count(m.id)::int AS messages,
      (SELECT count(*)::int FROM jobs j WHERE j.tenant_id=$1 AND j.type='inbound.actions') AS jobs
    FROM web_visitors v JOIN conversations c ON c.contact_id=v.contact_id AND c.web_widget_id=v.web_widget_id
    JOIN messages m ON m.conversation_id=c.id WHERE v.web_widget_id=$2`, [a!.accountId, widgetId]);
  const p95 = (list: number[]) => Math.round(list[Math.floor(list.length * 0.95)] ?? 0);
  console.info('[webchat load]', { sends: settled.length, rejected: rejected.length, busyRetries: busy,
    burstP95Ms: p95(burstTimings), steadyP95Ms: p95(steady), firstError });
  const messages = VISITORS * 2 + STEADY_SENDS;
  expect(counts[0]).toEqual({ contacts: VISITORS, conversations: VISITORS, messages, jobs: messages });
  expect(rejected.length, firstError).toBe(0);
  expect(p95(burstTimings)).toBeLessThan(BURST_P95_MS);
  expect(p95(steady)).toBeLessThan(STEADY_P95_MS);
}, 300_000);
