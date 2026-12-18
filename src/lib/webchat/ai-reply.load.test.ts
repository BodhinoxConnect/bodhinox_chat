// v1.5-i: a burst of replayed AI reply jobs on website chats. Opt-in and local-only:
// RUN_WEBCHAT_LOAD_TEST=1 (or RUN_LOAD_TESTS=1) npx vitest run --maxWorkers=1 src/lib/webchat/ai-reply.load.test.ts
// 1. 50 visitor chats, each with 3 AI replies stored 4 times at once (600 stores, three quarters of them replays).
//    Asserts: exactly one bot message per key, no store fails, and the p95 of one store (queueing included) stays under 8 s.
// 2. The limits under concurrency, through the real AI pipeline with the in-process fake model: 60 visitor messages
//    at once on a widget with ai_daily_cap 10 make at most 10 model calls; one visitor's burst of 30 makes at most 20.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { isLocalDatabaseHost } from '@/lib/db/test-db-guard';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { sendWebchatAiReply } from '@/lib/ai/webchat-send';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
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
let b: TenantFixture | undefined;

beforeAll(async () => {
  if (!enabled) return;
  process.env.WEBCHAT_ENABLED = 'true';
  ({ a, b } = await createTenantPair({ label: 'webchat-ai-load' }));
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat ai load test', 'ops@bodhinox.test')`, [a.accountId]);
}, 120_000);

afterAll(async () => {
  if (enabled && a) {
    delete process.env.WEBCHAT_ENABLED;
    const ids = [a.accountId, b?.accountId].filter(Boolean) as string[];
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [ids]).catch(() => undefined);
    await cleanupTenants(ids);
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

/** Workspace B answers website chats with the fake model: plan, web chat, AI config with every switch on. */
async function aiWorkspace(t: TenantFixture): Promise<void> {
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"web_chat":true,"ai_assistant":true}'::jsonb, '{}'::jsonb, 'web chat ai load test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
  await q(`UPDATE account_subscriptions SET plan_id=p.id, plan_version_id=v.id
    FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro' AND account_subscriptions.account_id=$1`, [t.accountId]);
  await q('DELETE FROM ai_configs WHERE account_id=$1', [t.accountId]);
  await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,
      webchat_auto_reply_enabled,auto_reply_max_per_conversation,created_by)
    VALUES($1,'gemini','gemini-test','Load test.',true,false,false,true,20,$2)`, [t.accountId, t.users.owner.userId]);
}

it.skipIf(!enabled)('[OPS-02] the website chat AI limits hold under concurrent visitor messages', async () => {
  const t = b!;
  process.env.WEBCHAT_AI_ENABLED = 'true';
  process.env.GEMINI_API_KEY = 'test-only-gemini-key';
  setAiTransportForTests(createFakeTransport());
  resetFakeCalls();
  try {
    await aiWorkspace(t);
    const page = parsePageUrl('https://shop.example.com/')!;
    const widget = async (settings: object) => (await q<{ id: string }>(
      'INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id',
      [t.accountId, `AI cap ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com'], JSON.stringify(settings)]))[0].id;
    /** One visitor message, returned as the AI job's input (no burst wait: every message is answered at once). */
    const message = async (widgetId: string, tokenHash: string | null) => {
      const w = { accountId: t.accountId, widgetId };
      const token = tokenHash ?? visitorTokenHash((await openSession({ ...w, tokenHash: null, page, referrerHost: null })).visitorToken!);
      const { messageId } = await ingestWebchatMessage({ ...w, tokenHash: token, clientMessageId: randomUUID(), text: `Question ${randomUUID().slice(0, 6)}?` });
      const [job] = await q<{ payload: Record<string, string> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbound.actions' AND dedupe_key=$2",
        [t.accountId, `inbound:${messageId}`]);
      const p = job.payload;
      return { token, run: () => dispatchInboundToAiReply({ accountId: t.accountId, conversationId: p.conversationId, contactId: p.contactId,
        configOwnerUserId: p.userId, inboundMessageId: p.metaMessageId, inboundRowId: p.messageId, routingChecked: true, requireHandoffOnUnavailable: false }) };
    };
    const chatCalls = () => fakeCalls().filter((c) => c.kind === 'chat').length;
    const botCount = async (widgetId: string) => (await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.web_widget_id=$1 AND m.sender_type='bot' AND m.ai_generated",
      [widgetId]))[0].n;

    // 60 visitors write at once on a widget with a daily cap of 10.
    const capped = await widget({ ai_replies: true, ai_daily_cap: 10 });
    const visitors = [];
    for (let i = 0; i < 60; i += 1) visitors.push(await message(capped, null));
    const settled = await Promise.allSettled(visitors.map((v) => v.run()));
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(0);
    const capCalls = chatCalls();
    console.info('[webchat ai load] daily cap', { messages: 60, modelCalls: capCalls });
    expect(capCalls).toBeGreaterThan(0);
    expect(capCalls).toBeLessThanOrEqual(10);
    expect(await botCount(capped)).toBe(capCalls);

    // One visitor's burst of 30 messages on a widget with room to spare: at most 20 AI replies.
    resetFakeCalls();
    const open = await widget({ ai_replies: true });
    let token: string | null = null;
    for (let i = 0; i < 30; i += 1) {
      const m = await message(open, token);
      token = m.token;
      await m.run();
    }
    const burstCalls = chatCalls();
    console.info('[webchat ai load] visitor burst', { messages: 30, modelCalls: burstCalls });
    expect(burstCalls).toBeGreaterThan(0);
    expect(burstCalls).toBeLessThanOrEqual(20);
    expect(await botCount(open)).toBe(burstCalls);
  } finally {
    setAiTransportForTests(null);
    delete process.env.WEBCHAT_AI_ENABLED;
    delete process.env.GEMINI_API_KEY;
  }
}, 300_000);
