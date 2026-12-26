// A04 (224) on a real PostgreSQL with the REAL flow engine: a quiet Instagram message goes in as the webhook brings it, through its
// real worker job, and a flow hands the chat over in that job or later. Meta is never called (fetch is stubbed).
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks/deliver', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: async () => {} }));

import { disconnectDatabases } from '@/lib/db/prisma';
import { handleFlowTimer } from '@/lib/flows/engine';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const igUser = `86${String(Date.now()).slice(-9)}`;
let n = 0;

describe.skipIf(!fixtureDatabaseUrls())('a flow hands over the chat of a quiet message (A04)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  const receipts: string[] = [];
  const handoff = (config: object = {}) => ({ node_key: 'first', node_type: 'handoff', config });

  async function flow(step: { node_key: string; node_type: string; config: object }, delay = 0) {
    const trigger = { frequency: 'every_time' }, first = { ...step, config: { ...step.config, ...(delay ? { delay_seconds: delay } : {}) } };
    const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'first' } }, first, { node_key: 'done', node_type: 'end', config: {} }];
    const [{ id }] = await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,'Mention','ig_story_mention',$3,'start','instagram') RETURNING id::text`, [a.accountId, a.users.owner.userId, trigger]);
    const [version] = await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'ig_story_mention',$3,'start','{}'::jsonb,'instagram',$4,$5) RETURNING id::text`, [a.accountId, id, trigger, JSON.stringify(nodes), a.users.owner.userId]);
    await q("UPDATE flows SET status='active',published_version_id=$1 WHERE id=$2", [version.id, id]);
  }
  async function deliver(sender: string, type: string, message: object = {}) {
    const mid = `mid.${randomUUID()}`;
    const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now() + ++n, messaging: [{ sender: { id: sender }, recipient: { id: igUser }, timestamp: Date.now() - 1000,
      message: { mid, attachments: [{ type, payload: { url: 'https://cdn.example.test/s.jpg' } }], ...message } }] }] };
    const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
    receipts.push(receiptId);
    await processInstagramWebhookJob({ receiptId });
    const [stored] = await q('SELECT id::text,conversation_id::text AS chat FROM messages WHERE account_id=$1 AND message_id=$2', [a.accountId, mid]);
    return { chat: stored.chat as string, payload: (await q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`inbound:${stored.id}`]))[0].payload };
  }
  /** A story mention from a new sender and its worker job. */
  async function mention(): Promise<string> {
    const { chat, payload } = await deliver(`6${igUser}${++n}`, 'story_mention');
    expect(payload.quiet).toBe(true);
    await processInboundActions(payload);
    return chat;
  }
  /** The flow.timer job the run waits for, due now. */
  async function due(chat: string) {
    const [run] = await q("SELECT id::text FROM flow_runs WHERE conversation_id=$1 AND status='active'", [chat]);
    await q("UPDATE flow_runs SET delay_until=now()-interval '1 second' WHERE id=$1", [run.id]);
    const [job] = await q("SELECT payload FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [run.id]);
    expect(await withJobScope({ accountId: a.accountId, role: 'owner' }, () => handleFlowTimer({ ...job.payload, accountId: a.accountId }))).toBe('fired');
  }
  const state = async (chat: string) => (await q('SELECT status,unread_count,assigned_agent_id::text AS assigned FROM conversations WHERE id=$1', [chat]))[0];
  /** How often each person was told about this chat, by kind. */
  const told = async (chat: string) => Object.fromEntries((await q(`SELECT type,(count(*)/count(DISTINCT user_id))::int AS times FROM notifications
    WHERE account_id=$1 AND conversation_id=$2 GROUP BY type`, [a.accountId, chat])).map((r) => [r.type, r.times]));

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'quiet-over' });
    a = pair.a;
    await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5)`,
      [a.accountId, igUser, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], a.users.owner.userId]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,instagram_quiet_messages) VALUES($1,$2)
      ON CONFLICT(account_id) DO UPDATE SET instagram_quiet_messages=EXCLUDED.instagram_quiet_messages`, [a.accountId, ['story_mention', 'shared_post']]);
  }, 120_000);
  afterAll(async () => {
    if (receipts.length) {
      await q("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId'=ANY($1::text[])", [receipts]);
      await q('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
    }
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ INBOX_RULES_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(key, value);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'refused', code: 100 } }), { status: 400, headers: { 'content-type': 'application/json' } })));
    await q('DELETE FROM flow_runs WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM flows WHERE account_id=$1', [a.accountId]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("in the message's own job: opens it unread, and only that job alerts the team", async () => {
    await flow(handoff());
    const chat = await mention();
    expect(await state(chat)).toEqual({ status: 'pending', unread_count: 1, assigned: null });
    expect((await q("SELECT end_reason FROM flow_runs WHERE conversation_id=$1", [chat]))[0].end_reason).toBe('handoff_node');
    expect(await told(chat)).not.toHaveProperty('handoff_unassigned');
  });

  it.each([
    ['a hand-over step', handoff()],
    ['a step Instagram does not have', { node_key: 'first', node_type: 'send_template', config: { template_name: 'x', language: 'en', next_node_key: 'done' } }],
    ['a run that fails', { node_key: 'first', node_type: 'send_message', config: { text: 'Hello', next_node_key: 'done' } }],
  ])('after a delay, %s: opens it unread and alerts the team once, also with the switch off by then', async (_name, first) => {
    for (const enabled of ['true', '']) {
      vi.stubEnv('INBOX_RULES_ENABLED', 'true');
      await q('DELETE FROM flow_runs WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM flows WHERE account_id=$1', [a.accountId]);
      await flow(first, 60);
      const chat = await mention();
      expect(await state(chat)).toEqual({ status: 'closed', unread_count: 0, assigned: null });
      vi.stubEnv('INBOX_RULES_ENABLED', enabled);
      await due(chat);
      expect(await state(chat)).toEqual({ status: 'pending', unread_count: 1, assigned: null });
      expect(await told(chat)).toMatchObject({ handoff_unassigned: 1 });
    }
  });

  it('after a delay to a member: opens it for them, without the alert that nobody has it', async () => {
    await flow(handoff({ assign_to: a.users.agent.userId }), 60);
    const chat = await mention();
    await due(chat);
    expect(await state(chat)).toEqual({ status: 'pending', unread_count: 1, assigned: a.users.agent.userId });
    expect(await told(chat)).not.toHaveProperty('handoff_unassigned');
  });

  it('a chat that is not closed by a quiet message is handed over as before, without this alert', async () => {
    await flow(handoff(), 60);
    const chat = await mention();
    await q("UPDATE conversations SET status='open' WHERE id=$1", [chat]);
    await due(chat);
    expect((await state(chat)).status).toBe('pending');
    expect(await told(chat)).not.toHaveProperty('handoff_unassigned');
  });

  it('a post sent as a reply is an answer, also when the message it answers is not stored here', async () => {
    const plain = await deliver(`6${igUser}${++n}`, 'share');
    expect([plain.payload.quiet, (await state(plain.chat)).status]).toEqual([true, 'closed']);
    const reply = await deliver(`6${igUser}${++n}`, 'share', { reply_to: { mid: `mid.${randomUUID()}` } });
    expect([reply.payload.quiet, (await state(reply.chat)).status]).toEqual([undefined, 'open']);
    expect(reply.payload).not.toHaveProperty('answers');
  });
});
