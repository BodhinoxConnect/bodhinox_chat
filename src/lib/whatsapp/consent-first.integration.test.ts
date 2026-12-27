// STOP and START that open a new chat, on PostgreSQL through the whole inbound.actions job; nothing calls Meta (fetch is stubbed).
// The opt-out is recorded before the conversation.created step on WhatsApp (settings switch off and on) and Instagram, so it
// survives that step ending the job for good: an unclear error, or a worker that died in it (its checkpoint stays 'dispatching').
// The healthy job still sends both webhooks and one confirmation once, also when it was half done or runs again.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hook = vi.hoisted(() => ({ fails: false }));
vi.mock('@/lib/webhooks/deliver', async (original) => {
  const actual = await original<typeof import('@/lib/webhooks/deliver')>();
  return { ...actual, dispatchWebhookEvent: (async (...args) => {
    if (hook.fails && args[2] === 'conversation.created') throw new Error('unclear outcome');
    return actual.dispatchWebhookEvent(...args);
  }) as typeof actual.dispatchWebhookEvent };
});

import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from './encryption';
import { processInboundActions } from './inbound-actions';
import type { MessageActionsPayload } from './ingest';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const account = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const INSTAGRAM_ENV = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' };
let db: pg.Client, number = '', instagram = '', flow = '', people = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const sends = vi.fn();

/** A new chat with its first message and a flow of the contact still running. */
async function newChat(channel: 'whatsapp' | 'instagram', text: string): Promise<{ job: MessageActionsPayload; run: string }> {
  const n = String(++people).padStart(2, '0'), ig = channel === 'instagram';
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'New') RETURNING id",
    [account, user, ig ? `ig:97${seed}${n}` : `91${seed}${n}`]))[0].id;
  if (ig) await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)',
    [account, contact, instagram, `97${seed}${n}`]);
  const conversation = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [account, user, contact, channel, ig ? null : number, ig ? instagram : null]))[0].id;
  const run = (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key)
    VALUES($1,$2,$3,$4,$5,'active','ask') RETURNING id`, [account, flow, user, contact, conversation]))[0].id;
  const metaMessageId = `${ig ? 'mid' : 'wamid'}.${randomUUID()}`;
  const messageId = (await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [account, conversation, text, metaMessageId]))[0].id;
  return { run, job: { kind: 'message', accountId: account, userId: user, conversationId: conversation, contactId: contact, messageId, metaMessageId,
    interactiveReplyId: null, contentType: 'text', contentText: text, wasContactCreated: true, wasConversationCreated: true, isFirstInboundMessage: true } };
}
const optedOut = async (channel: string, { contactId }: MessageActionsPayload) =>
  (await q(`SELECT ${channel === 'instagram' ? 'instagram_opted_out_at' : 'opted_out_at'} IS NOT NULL AS out FROM contacts WHERE id=$1`, [contactId]))[0].out;
const webhooks = async ({ conversationId }: MessageActionsPayload) => (await q(`SELECT payload FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery'
  ORDER BY created_at, payload->>'event'`, [account])).map(({ payload }) => JSON.parse(payload.payload)).filter(({ data }) => data.conversation_id === conversationId);
const stages = async ({ messageId }: MessageActionsPayload) => Object.fromEntries((await q(
  'SELECT stage, status FROM inbound_action_steps WHERE message_id=$1', [messageId])).map(({ stage, status }) => [stage, status]));
const checkpoint = ({ messageId }: MessageActionsPayload, status: string) => q(
  `INSERT INTO inbound_action_steps(account_id,message_id,stage,status,context) VALUES($1,$2,'conversation_webhook',$3,'{"result":null}')`, [account, messageId, status]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('STOP and START that open a new chat', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Consent','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Consent first',$2)", [account, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'`, [account]);
    number = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
      VALUES($1,$2,$3,$4,'connected','Line',$5) RETURNING id`, [account, user, `63${seed}`, encrypt('test-only-token'), `waba-63-${seed}`]))[0].id;
    instagram = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id`,
    [account, `85${seed}`, encrypt('test-only-ig-token'), user]))[0].id;
    flow = (await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Running','manual') RETURNING id", [account, user]))[0].id;
    await q("INSERT INTO consent_settings(account_id,opt_out_reply,opt_in_reply) VALUES($1,'You are unsubscribed.','Welcome back.')", [account]);
    await q("INSERT INTO instagram_consent_settings(account_id,opt_out_reply,opt_in_reply) VALUES($1,'You are unsubscribed.','Welcome back.')", [account]);
    await q(`INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels)
      VALUES($1,$2,'https://hooks.example.test/x','x','{conversation.created,message.received}','{whatsapp,instagram}')`, [account, user]);
  });
  beforeEach(() => {
    hook.fails = false;
    sends.mockReset();
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      if (!String(init?.body).includes('"sender_action"')) sends();
      const id = `out.${randomUUID()}`;
      return new Response(JSON.stringify({ messages: [{ id: `wamid.${id}` }], message_id: `mid.${id}`, recipient_id: '1' }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await q('DELETE FROM accounts WHERE id=$1', [account]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe.each([
    { name: 'WhatsApp', channel: 'whatsapp' as const, env: { WHATSAPP_CONSENT_SETTINGS_ENABLED: '' }, replies: 0 },
    { name: 'WhatsApp with its own settings', channel: 'whatsapp' as const, env: { WHATSAPP_CONSENT_SETTINGS_ENABLED: 'true' }, replies: 1 },
    { name: 'Instagram', channel: 'instagram' as const, env: { WHATSAPP_CONSENT_SETTINGS_ENABLED: '' }, replies: 1 },
  ])('$name', ({ channel, env, replies }) => {
    beforeEach(() => { for (const [key, value] of Object.entries({ ...INSTAGRAM_ENV, ...env })) vi.stubEnv(key, value); });

    it.each(['ends with an unclear error', 'was cut off by a dead worker'])('records STOP although the conversation.created step %s', async (how) => {
      const { job, run } = await newChat(channel, 'STOP');
      if (how.startsWith('ends')) hook.fails = true;
      else await checkpoint(job, 'dispatching');
      await expect(processInboundActions(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
      expect(await optedOut(channel, job)).toBe(true);
      expect(await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run])).toEqual([{ status: 'cancelled', end_reason: 'contact_opted_out' }]);
      hook.fails = false;
      // The unclear step is never repeated, and nothing after it runs.
      await expect(processInboundActions(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
      expect(Object.keys(await stages(job)).sort()).toEqual(['consent_opt_out', 'conversation_webhook']);
      expect(await webhooks(job)).toEqual([]);
      expect(sends).not.toHaveBeenCalled();
    });

    it('records START although the conversation.created step is unclear', async () => {
      const { job } = await newChat(channel, 'START');
      await q('UPDATE contacts SET opted_out_at=now(), instagram_opted_out_at=now() WHERE id=$1', [job.contactId]);
      // They wrote it after that opt-out.
      await q('UPDATE messages SET created_at=now() WHERE id=$1', [job.messageId]);
      hook.fails = true;
      await expect(processInboundActions(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
      expect(await optedOut(channel, job)).toBe(false);
    });

    it.each([false, true])('a healthy STOP sends both webhooks and the one answer once (conversation.created already sent: %s)', async (halfDone) => {
      const { job } = await newChat(channel, 'STOP');
      if (halfDone) await checkpoint(job, 'completed');
      await processInboundActions(job);
      await processInboundActions(job);
      expect(await optedOut(channel, job)).toBe(true);
      const ids = { conversation_id: job.conversationId, contact_id: job.contactId, ...(channel === 'instagram' ? { channel } : {}) };
      const sent = await webhooks(job);
      expect(sent.map(({ event }) => event).sort()).toEqual(halfDone ? ['message.received'] : ['conversation.created', 'message.received']);
      if (!halfDone) expect(sent.find(({ event }) => event === 'conversation.created').data).toEqual(ids);
      expect(sends).toHaveBeenCalledTimes(replies);
      // When the STOP was sent, webhooks and the answer; no flow, automation, AI or away step.
      expect(await stages(job)).toEqual({ consent_opt_out: 'completed', conversation_webhook: 'completed', message_webhook: 'completed',
        ...(replies ? { 'consent_reply:opt_out': 'completed' } : {}) });
    });
  });
});
