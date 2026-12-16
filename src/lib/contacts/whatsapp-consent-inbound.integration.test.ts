// v1.1-h on PostgreSQL, through the whole inbound.actions job; Meta is never called (fetch is stubbed).
// - A STOP with a saved reply records consent, then sends one confirmation through an outbound intent; a
//   redelivery sends nothing more, and an unclear send waits for review and is never repeated.
// - Blocked contact, suspended workspace, disconnected number: consent recorded, no intent, no message. A chat
//   an agent took over still gets the confirmation.
// - Only the exact button this workspace sent to this contact opts back in, with one audit row; a replayed
//   opt-in never undoes a later STOP.
// - Switch off: a saved row does nothing.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { resubscribeButtonId } from './consent-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
const OPT_OUT_REPLY = 'You are unsubscribed.', OPT_IN_REPLY = 'You are subscribed again.';
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
interface Thread { account: string; user: string; contact: string; conversation: string; number: string }
let a: Thread, b: Thread, phones = 0;

async function thread(account: string, user: string, number: string): Promise<Thread> {
  const phone = `91${seed}${String(++phones).padStart(2, '0')}`;
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Consent') RETURNING id", [account, user, phone]))[0].id;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, contact, number]))[0].id;
  return { account, user, contact, conversation, number };
}
/** Stores the customer's message and returns the job the webhook would queue for it. */
async function inbound(t: Thread, text: string, replyId: string | null = null): Promise<MessageActionsPayload> {
  const metaMessageId = `wamid.${randomUUID()}`;
  const contentType = replyId ? 'interactive' : 'text';
  const id = (await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id)
    VALUES($1,$2,'customer',$3,$4,$5,$6) RETURNING id`, [t.account, t.conversation, contentType, text, metaMessageId, replyId]))[0].id;
  return { kind: 'message', accountId: t.account, userId: t.user, conversationId: t.conversation, contactId: t.contact, messageId: id, metaMessageId,
    interactiveReplyId: replyId, contentType, contentText: text, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false };
}
const consent = async (t: Thread) => (await q(`SELECT opted_out_at IS NOT NULL AS wa_out, opt_out_source, opted_in_at IS NOT NULL AS wa_in,
  instagram_opted_out_at IS NOT NULL AS ig_out FROM contacts WHERE id=$1`, [t.contact]))[0];
const intents = async (job: MessageActionsPayload) =>
  q('SELECT idempotency_key, status FROM outbound_intents WHERE idempotency_key LIKE $1 ORDER BY 1', [`%consent:${job.messageId}:%`]);
const botMessages = async (t: Thread) =>
  q("SELECT content_text, interactive_payload FROM messages WHERE conversation_id=$1 AND sender_type='bot' ORDER BY created_at", [t.conversation]);
const settings = (account: string, values: Record<string, unknown>) => {
  const columns = Object.keys(values);
  return q(`INSERT INTO consent_settings(account_id,${columns.join(',')}) VALUES($1,${columns.map((_, i) => `$${i + 2}`).join(',')})
    ON CONFLICT(account_id) DO UPDATE SET ${columns.map((c) => `${c}=EXCLUDED.${c}`).join(',')}`, [account, ...Object.values(values)]);
};
const meta = vi.fn();

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp STOP and START with the workspace settings (v1.1-h)', { timeout: 120_000 }, () => {
  let numberA = '', numberB = '';
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    for (const [account, user] of [[A, ownerA], [B, ownerB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Consent','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Consent',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
    const number = async (account: string, user: string, digit: string) => (await q(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
       VALUES($1,$2,$3,$4,'connected','Line',$5) RETURNING id`, [account, user, `${digit}${seed}`, encrypt('test-only-token'), `waba-${digit}-${seed}`]))[0].id;
    numberA = await number(A, ownerA, '61');
    numberB = await number(B, ownerB, '62');
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    meta.mockReset();
    meta.mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', meta);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const account of [A, B]) await settings(account, { opt_out_keywords: ['basta'], opt_in_keywords: ['volver'],
      opt_out_reply: OPT_OUT_REPLY, opt_in_reply: OPT_IN_REPLY, resubscribe_button: true, all_channels: false });
    a = await thread(A, ownerA, numberA);
    b = await thread(B, ownerB, numberB);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it("records the workspace's own word and confirms once, also when the job runs again", async () => {
    const job = await inbound(a, ' Basta ');
    await processInboundActions(job);
    await processInboundActions(job);
    expect(await consent(a)).toMatchObject({ wa_out: true, opt_out_source: 'keyword', ig_out: false });
    expect(meta).toHaveBeenCalledTimes(1);
    expect(await intents(job)).toEqual([{ idempotency_key: `${A}:consent:${job.messageId}:opt_out`, status: 'accepted' }]);
    const sent = await botMessages(a);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ content_text: OPT_OUT_REPLY,
      interactive_payload: { buttons: [{ id: resubscribeButtonId(job.messageId), title: 'Resubscribe' }] } });
    expect(await consent(b)).toMatchObject({ wa_out: false });
  });

  it('leaves an unclear send for review and never repeats it', async () => {
    meta.mockRejectedValue(new Error('socket hang up'));
    const flow = (await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Running','manual') RETURNING id", [A, ownerA]))[0].id;
    const run = (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key)
      VALUES($1,$2,$3,$4,$5,'active','ask') RETURNING id`, [A, flow, ownerA, a.contact, a.conversation]))[0].id;
    const job = await inbound(a, 'STOP');
    await expect(processInboundActions(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    const calls = meta.mock.calls.length;
    // The unclear reply holds back nothing else: the running flow has ended and the webhook step is done.
    expect(await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run])).toEqual([{ status: 'cancelled', end_reason: 'contact_opted_out' }]);
    expect(await q("SELECT 1 FROM inbound_action_steps WHERE message_id=$1 AND stage='message_webhook' AND status='completed'", [job.messageId])).toHaveLength(1);
    await expect(processInboundActions(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect(meta).toHaveBeenCalledTimes(calls);
    expect((await intents(job)).map((row) => row.status)).toEqual(['unknown']);
    expect((await q("SELECT status FROM inbound_action_steps WHERE message_id=$1 AND stage='consent_reply:opt_out'", [job.messageId]))[0].status).toBe('uncertain');
    expect(await consent(a)).toMatchObject({ wa_out: true });
    expect(await botMessages(a)).toEqual([]);
  });

  it('records consent but sends nothing to a blocked contact, from a suspended workspace or a disconnected number', async () => {
    const refused = async (code: string) => {
      const job = await inbound(a, 'STOP');
      await processInboundActions(job);
      expect(await consent(a)).toMatchObject({ wa_out: true });
      expect(await intents(job)).toEqual([]);
      expect((await q("SELECT context FROM inbound_action_steps WHERE message_id=$1 AND stage='consent_reply:opt_out'", [job.messageId]))[0].context)
        .toEqual({ result: `skipped:${code}` });
    };
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [a.contact]);
    await refused('contact_blocked');
    a = await thread(A, ownerA, numberA);
    await q(`INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email)
      VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')`, [A]);
    try { await refused('workspace_suspended'); } finally { await q('DELETE FROM account_lifecycle WHERE account_id=$1', [A]); }
    a = await thread(A, ownerA, numberA);
    const [{ access_token: token }] = await q('SELECT access_token FROM whatsapp_config WHERE id=$1', [numberA]);
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [numberA]);
    try { await refused('number_unavailable'); } finally {
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [numberA, token]);
    }
    expect(meta).not.toHaveBeenCalled();
  });

  it('still confirms in a chat an agent took over', async () => {
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [a.conversation]);
    await processInboundActions(await inbound(a, 'STOP'));
    expect(await botMessages(a)).toHaveLength(1);
  });

  it('opts back in from the delivered button, with one audit row and one reply', async () => {
    const stop = await inbound(a, 'STOP');
    await processInboundActions(stop);
    // Send records are deleted after 30 days; the button in the customer's chat keeps working.
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
    const tap = await inbound(a, 'Resubscribe', resubscribeButtonId(stop.messageId));
    await processInboundActions(tap);
    await processInboundActions(tap);
    expect(await consent(a)).toMatchObject({ wa_out: false, wa_in: true });
    expect((await intents(tap)).map((row) => row.status)).toEqual(['accepted']);
    expect((await botMessages(a)).map((row) => row.content_text)).toEqual([OPT_OUT_REPLY, OPT_IN_REPLY]);
    expect(await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='contact.consent_changed' AND resource_id=$2", [A, a.contact]))
      .toEqual([{ user_id: null, metadata: { channel: 'whatsapp', state: 'opted_in', source: 'resubscribe_button', message_id: tap.messageId } }]);
  });

  it('never lets a replayed START undo a later STOP', async () => {
    const start = await inbound(a, 'START');
    await processInboundActions(start);
    await processInboundActions(await inbound(a, 'STOP'));
    await processInboundActions(start);
    expect(await consent(a)).toMatchObject({ wa_out: true });
  });

  it("ignores the button of another contact or another workspace, and one that was never sent", async () => {
    const stop = await inbound(a, 'STOP');
    await processInboundActions(stop);
    const stopB = await inbound(b, 'STOP');
    await processInboundActions(stopB);
    const other = await thread(A, ownerA, numberA);
    await q("UPDATE contacts SET opted_out_at=now(), opt_out_source='agent' WHERE id=$1", [other.contact]);
    const ordinary = await inbound(a, 'hello');
    for (const [t, id] of [[other, stop.messageId], [a, stopB.messageId], [a, ordinary.messageId], [a, randomUUID()]] as const) {
      const tap = await inbound(t, 'Resubscribe', resubscribeButtonId(id));
      await processInboundActions(tap);
      expect(await consent(t)).toMatchObject({ wa_out: true });
      expect(await intents(tap)).toEqual([]);
      // It went on as an ordinary reply.
      expect(await q("SELECT 1 FROM inbound_action_steps WHERE message_id=$1 AND stage='quick_reply_action'", [tap.messageId])).toHaveLength(1);
    }
  });

  it('changes WhatsApp and Instagram together when the workspace chose every channel', async () => {
    await settings(A, { all_channels: true });
    await processInboundActions(await inbound(a, 'STOP'));
    expect(await consent(a)).toMatchObject({ wa_out: true, ig_out: true });
    await processInboundActions(await inbound(a, 'volver'));
    expect(await consent(a)).toMatchObject({ wa_out: false, wa_in: true, ig_out: false });
  });

  it('switch off: a saved row does nothing', async () => {
    const before = await inbound(a, 'STOP');
    await processInboundActions(before);
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', '');
    await settings(A, { all_channels: true });
    meta.mockClear();
    await processInboundActions(await inbound(a, 'Resubscribe', resubscribeButtonId(before.messageId)));
    expect(await consent(a)).toMatchObject({ wa_out: true });
    const t = await thread(A, ownerA, numberA);
    await processInboundActions(await inbound(t, 'basta'));
    expect(await consent(t)).toMatchObject({ wa_out: false });
    const stop = await inbound(t, 'STOP');
    await processInboundActions(stop);
    expect(await consent(t)).toMatchObject({ wa_out: true, ig_out: false });
    expect(await intents(stop)).toEqual([]);
    expect(await botMessages(t)).toEqual([]);
    expect(meta).not.toHaveBeenCalled();
  });
});
