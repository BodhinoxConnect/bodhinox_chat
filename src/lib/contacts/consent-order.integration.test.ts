// A customer's STOP and START count in the order they were sent (consent-order.ts), on PostgreSQL. Messages come in through the real webhook
// processing of both channels and their jobs run in the order the real queue gives them. Meta is never called (fetch is stubbed).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sendApiConversationText } from '@/lib/api/v1/conversation-send';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete, CHAT_DELETE_JOB } from '@/lib/inbox/chat-delete-job';
import { hideMessage } from '@/lib/inbox/message-hide';
import { runScheduledReplies } from '@/lib/inbox/scheduled-replies';
import { sendInstagramFromComposer } from '@/lib/instagram/composer-send';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { claimJob, finishJob, type Job } from '@/lib/jobs/queue';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { InboundActionsPayload } from '@/lib/whatsapp/ingest';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { recordStart } from './consent-order';
import { resubscribeButtonId } from './consent-settings';
import { setInstagramConsentByMember } from './instagram-member-consent';
import { setWhatsAppConsent } from './whatsapp-consent';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), user = randomUUID();
const me = { accountId: A, userId: user, role: 'owner' as const };
const seed = String(Date.now()).slice(-7);
const shop = `83${seed}01`;
let owner: pg.Client, n = 0, flow = '';
const lines: string[] = [];
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(3, '0')}`;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const sends = vi.fn();

type Channel = 'whatsapp' | 'instagram';
const cases: { name: string; channel: Channel; on: string }[] = [
  { name: 'WhatsApp, settings switch off', channel: 'whatsapp', on: '' }, { name: 'WhatsApp, settings switch on', channel: 'whatsapp', on: 'true' },
  { name: 'Instagram, settings switch off', channel: 'instagram', on: '' }, { name: 'Instagram, settings switch on', channel: 'instagram', on: 'true' },
];
/** Seconds ago, as Meta gives it: a whole second. */
const at = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;
interface Written { id: string; meta: string; contact: string; chat: string }
/** One customer of a channel; every message comes in through the webhook. */
function customer(channel: Channel, line = 0, from = next(channel === 'instagram' ? '6' : '9196')) {
  const raw = async (message: Record<string, unknown>, time: number, meta: string) => {
    if (channel === 'whatsapp') await processWebhook({ entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: lines[line], display_phone_number: '15550001111' },
      contacts: [{ wa_id: from, profile: { name: 'Order test' } }], messages: [{ from, id: meta, timestamp: String(time), ...message }] } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
    else {
      const body = { object: 'instagram', entry: [{ id: shop, time: Date.now() + (++n), messaging: [{ sender: { id: from }, recipient: { id: shop }, timestamp: time * 1000, ...message }] }] };
      await processInstagramWebhookJob({ receiptId: await persistInstagramWebhook(JSON.stringify(body), body) });
    }
  };
  const find = async (meta: string): Promise<Written> => (await q('SELECT m.id, m.message_id AS meta, c.contact_id AS contact, c.id AS chat FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.message_id=$1', [meta]))[0];
  return { from, raw, find,
    write: async (text: string, time: number, meta = next(channel === 'instagram' ? 'mid-o' : 'wamid.o')) => {
      await raw(channel === 'whatsapp' ? { type: 'text', text: { body: text } } : { message: { mid: meta, text } }, time, meta);
      return find(meta);
    },
    edit: (message: Written, text: string, time: number) => raw(channel === 'whatsapp' ? { type: 'edit', edit: { original_message_id: message.meta, message: { type: 'text', text: { body: text } } } }
      : { message_edit: { mid: message.meta, text, num_edit: 1 } }, time, next('wamid.e')),
  };
}
const column = (channel: Channel) => (channel === 'instagram' ? 'instagram_opted_out_at' : 'opted_out_at');
const out = async (contact: string, channel: Channel) => (await q(`SELECT ${column(channel)} IS NOT NULL AS out FROM contacts WHERE id=$1`, [contact]))[0].out as boolean;
/** The next inbound.actions job, as the worker takes it. */
async function claim(): Promise<Job> {
  for (;;) {
    const job = await claimJob('inbound');
    if (!job) throw new Error('No job is due');
    if (job.type === 'inbound.actions') return job;
    await finishJob(job);
  }
}
const work = (job: Job) => processInboundActions(job.payload as unknown as InboundActionsPayload);
const run = async (job: Job) => { const error = await work(job).then(() => undefined, (e: Error) => e); await finishJob(job, error); return error?.name; };
const textOf = (job: Job) => job.payload.contentText;
/** Fails this job once for a moment, and later makes its retry due. */
const failOnce = (job: Job) => finishJob(job, new Error('connection reset'));
const retryNow = (job: Job) => q('UPDATE jobs SET run_at=now() WHERE id=$1', [job.id]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('STOP and START count in the order they were sent', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Order','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Consent order',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, user]);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'`, [A]);
    for (const name of ['One', 'Two']) {
      lines.push(next('75'));
      await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at,coexistence_onboarded_at,display_name)
        VALUES($1,$2,$3,$4,$5,$6,'connected',now(),now(),$7)`, [A, user, lines.at(-1), next('74'), encrypt('test-only-token'), encrypt('test-only-verify'), name]);
    }
    await q("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5)",
      [A, shop, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], user]);
    flow = (await q("INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope) VALUES($1,$2,'Welcome','manual','instagram') RETURNING id", [A, user]))[0].id;
    await q("INSERT INTO consent_settings(account_id,opt_out_reply,opt_in_reply,opt_out_keywords,resubscribe_button) VALUES($1,'You are unsubscribed.','Welcome back.','{enough}',true)", [A]);
    await q("INSERT INTO instagram_consent_settings(account_id,opt_in_reply,opt_out_keywords) VALUES($1,'Welcome back.','{enough}')", [A]);
  });
  beforeEach(async () => {
    for (const [key, value] of Object.entries({ INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
      APP_URL: 'https://app.example.test', WHATSAPP_MESSAGE_EDIT_ENABLED: 'true', INSTAGRAM_MESSAGE_EDIT_ENABLED: 'true', WHATSAPP_CONSENT_SETTINGS_ENABLED: '' })) vi.stubEnv(key, value);
    await q('DELETE FROM jobs');
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
    await q('UPDATE consent_settings SET all_channels=false WHERE account_id=$1', [A]);
    sends.mockReset();
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      if (!String(init?.body).includes('"sender_action"')) sends(String(init?.body));
      const id = randomUUID();
      return new Response(JSON.stringify({ messages: [{ id: `wamid.${id}` }], message_id: `mid.${id}`, recipient_id: '1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]).catch(() => undefined);
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe.each(cases)('$name', ({ channel, on }) => {
    beforeEach(() => { vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', on); });
    const welcomes = () => sends.mock.calls.filter(([body]) => String(body).includes('Welcome back.')).length;

    it.each(['before', 'after'])('a START that fails %s it is recorded and is tried again after a STOP changes nothing', async (when) => {
      const c = customer(channel);
      await c.write('START', at(60));
      const start = await claim();
      if (when === 'after') await work(start);
      await failOnce(start);
      const said = welcomes();
      const { contact } = await c.write('STOP', at(30));
      const stop = await claim();
      expect(textOf(stop)).toBe('STOP');
      expect(await run(stop)).toBeUndefined();
      await retryNow(start);
      const again = await claim();
      expect(again.id).toBe(start.id);
      expect(await run(again)).toBeUndefined();
      expect(await out(contact, channel)).toBe(true);
      expect(welcomes()).toBe(said);
      // No bot takes it either: no flow, automation, AI or away step.
      const steps = (await q('SELECT stage FROM inbound_action_steps WHERE message_id=$1', [start.payload.messageId])).map((row) => row.stage);
      expect(steps.filter((stage) => !['conversation_webhook', 'message_webhook', 'consent_opt_in', 'consent_reply:opt_in'].includes(stage))).toEqual([]);
    });

    it('a START whose delivery is handled after the STOP changes nothing', async () => {
      const c = customer(channel);
      const { contact } = await c.write('STOP', at(30));
      await run(await claim());
      await c.write('START', at(60));
      await run(await claim());
      expect(await out(contact, channel)).toBe(true);
      expect(welcomes()).toBe(0);
    });

    it('a START after the STOP still opts in, also when both waited; at the same second the STOP counts', async () => {
      const c = customer(channel);
      const { contact } = await c.write('STOP', at(60));
      await c.write('START', at(30));
      await run(await claim());
      expect(await out(contact, channel)).toBe(true);
      await run(await claim());
      expect(await out(contact, channel)).toBe(false);
      const second = at(10);
      await c.write('STOP', second);
      await run(await claim());
      await c.write('START', second);
      await run(await claim());
      expect(await out(contact, channel)).toBe(true);
    });

    it('a manual opt-out after the START counts, and one before it does not hold it back', async () => {
      const c = customer(channel), byTeam = (contact: string, state: 'opted_in' | 'opted_out') => (channel === 'instagram' ? setInstagramConsentByMember(me, contact, state) : setWhatsAppConsent(me, contact, state));
      const { contact } = await c.write('START', at(5));
      const start = await claim();
      await failOnce(start);
      await byTeam(contact, 'opted_out');
      await retryNow(start);
      await run(await claim());
      expect(await out(contact, channel)).toBe(true);
      await q("UPDATE contact_consent_events SET created_at=now() - interval '1 hour' WHERE contact_id=$1", [contact]);
      await c.write('START', at(0));
      await run(await claim());
      expect(await out(contact, channel)).toBe(false);
    });

    it.each(['STOP', 'hello'])('an edit into a STOP counts when it was made (first text %s)', async (first) => {
      const c = customer(channel), message = await c.write(first, at(90));
      await run(await claim());
      await c.write('START', at(60));
      const start = await claim();
      await failOnce(start);
      await c.edit(message, 'Stop!', at(30));
      // The words are gone again; when the STOP was sent stays.
      await q("UPDATE messages SET content_text='Thanks' WHERE id=$1", [message.id]);
      await q("UPDATE contacts SET opted_out_at=now(), instagram_opted_out_at=now() WHERE id=$1", [message.contact]);
      await retryNow(start);
      await run(await claim());
      expect(await out(message.contact, channel)).toBe(true);
    });

    it('the STOP is recorded although its time cannot be kept', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { contact } = await customer(channel).write('STOP', at(5));
      const job = await claim();
      await q(`CREATE OR REPLACE FUNCTION refuse_stop_time() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.stage='consent_opt_out' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
      await q('CREATE TRIGGER refuse_stop_time BEFORE INSERT ON inbound_action_steps FOR EACH ROW EXECUTE FUNCTION refuse_stop_time()');
      try { expect(await run(job)).toBeUndefined(); }
      finally { await q('DROP TRIGGER refuse_stop_time ON inbound_action_steps'); await q('DROP FUNCTION refuse_stop_time()'); }
      expect(await out(contact, channel)).toBe(true);
      expect(console.error).toHaveBeenCalledWith('[consent] stop_time_not_noted', expect.not.objectContaining({ message: expect.anything() }));
    });

    // Clearing or deleting a chat removes the jobs of its messages.
    it.each(['clear', 'delete'] as const)('a STOP waiting for its retry is recorded before a %s removes its job, unless a START came after it', async (action) => {
      const c = customer(channel);
      const stop = await c.write(channel === 'whatsapp' && !on ? 'STOP' : 'Enough', at(60));
      await failOnce(await claim());
      await remove(stop.chat, action);
      expect(await out(stop.contact, channel)).toBe(true);
      expect(await q("SELECT 1 FROM jobs WHERE type='inbound.actions' AND tenant_id=$1", [A])).toEqual([]);
      expect(sends).not.toHaveBeenCalled();
      // The time of the STOP outlives its message: a START sent before it and delivered late changes nothing.
      await c.write('START', at(90));
      await run(await claim());
      expect(await out(stop.contact, channel)).toBe(true);

      const d = customer(channel), early = await d.write('STOP', at(60));
      const waiting = await claim();
      await failOnce(waiting);
      await d.write('START', at(30));
      await run(await claim());
      await remove(early.chat, action);
      expect(await out(early.contact, channel)).toBe(false);
    });
  });

  /** The accepted request and the worker's whole pass. */
  async function remove(chat: string, action: 'clear' | 'delete') {
    await requestChatDelete(me, chat, action);
    const [job] = await q('SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type=$2', [A, CHAT_DELETE_JOB]);
    const result = await runChatDelete(A, job.payload, job.id);
    await q('DELETE FROM jobs WHERE type=$1', [CHAT_DELETE_JOB]);
    return result;
  }

  it.each(cases.filter(({ channel, on }) => channel === 'instagram' || on))('"Send again" on the unclear answer to a START, after a STOP: $name', async ({ channel, on }) => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', on);
    const c = customer(channel), answer = globalThis.fetch;
    vi.stubGlobal('fetch', async () => { throw new TypeError('socket hang up'); });
    const { contact } = await c.write('START', at(5));
    const start = await claim();
    expect(await run(start)).toBe('UncertainDispatchError');
    vi.stubGlobal('fetch', answer);
    await c.write('STOP', at(1));
    await run(await claim());
    const [intent] = await q("SELECT id FROM outbound_intents WHERE account_id=$1 AND status='unknown'", [A]);
    await q('UPDATE outbound_intents SET job_id=$2 WHERE id=$1', [intent.id, start.id]);
    expect(await resolveNeedsReview(me, intent.id, 'send_again')).toMatchObject({ requeued: true });
    sends.mockClear();
    await run(await claim());
    expect(await out(contact, channel)).toBe(true);
    expect(sends).not.toHaveBeenCalled();
  });

  it('two WhatsApp numbers of the workspace: a STOP on one counts for a START waiting on the other, also after its chat was cleared', async () => {
    for (const cleared of [false, true]) {
      const one = customer('whatsapp', 0), two = customer('whatsapp', 1, one.from);
      await one.write('START', at(60));
      const start = await claim();
      await failOnce(start);
      const stop = await two.write('STOP', at(30));
      await run(await claim());
      if (cleared) expect(await remove(stop.chat, 'clear')).toBe('cleared');
      await retryNow(start);
      const again = await claim();
      expect(again.id).toBe(start.id);
      await run(again);
      expect(await out(stop.contact, 'whatsapp')).toBe(true);
    }
  });

  it.each([true, false])('a STOP on Instagram and an older START on WhatsApp, STOP on every channel: %s', async (all) => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    await q('UPDATE consent_settings SET all_channels=$2 WHERE account_id=$1', [A, all]);
    const wa = customer('whatsapp'), ig = customer('instagram');
    const start = await wa.write('START', at(60)), stop = await ig.write('STOP', at(30));
    // Both chats belong to one contact, as after linking its two identities.
    await q('UPDATE conversations SET contact_id=$2 WHERE id=$1', [start.chat, stop.contact]);
    const jobs = [await claim(), await claim()];
    for (const job of jobs) job.payload.contactId = stop.contact;
    await run(jobs.find((job) => textOf(job) === 'STOP')!);
    await run(jobs.find((job) => textOf(job) === 'START')!);
    expect([await out(stop.contact, 'instagram'), await out(stop.contact, 'whatsapp')]).toEqual([true, all]);
    if (!all) expect((await q('SELECT opted_in_at FROM contacts WHERE id=$1', [stop.contact]))[0].opted_in_at).toBeInstanceOf(Date);
  });

  it('Resubscribe: a tap in the same second as its STOP opts in; after another STOP, or a later edit into one, it does not', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    for (const later of ['none', 'stop', 'edit']) {
      const c = customer('whatsapp'), second = at(30), stop = await c.write('STOP', second);
      await run(await claim());
      if (later === 'stop') { await c.write('STOP', at(10)); await run(await claim()); }
      if (later === 'edit') await c.edit(stop, 'stop', at(10));
      const tap = next('wamid.tap');
      await c.raw({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: resubscribeButtonId(stop.id), title: 'Resubscribe' } } }, second, tap);
      await run(await claim());
      expect(await out(stop.contact, 'whatsapp'), later).toBe(later !== 'none');
      expect(await q("SELECT 1 FROM audit_logs WHERE resource_id=$1 AND action='contact.consent_changed'", [stop.contact])).toHaveLength(later === 'none' ? 1 : 0);
    }
  });

  it('the opt-in flow does not start for a START that a STOP overtook', async () => {
    await q('UPDATE instagram_consent_settings SET opt_in_flow_id=$2 WHERE account_id=$1', [A, flow]);
    try {
      const c = customer('instagram'), stop = await c.write('STOP', at(30));
      await run(await claim());
      await c.write('START', at(60));
      await run(await claim());
      expect(await q("SELECT 1 FROM inbound_action_steps s JOIN messages m ON m.id=s.message_id WHERE m.conversation_id=$1 AND s.stage LIKE 'consent_flow:%'", [stop.chat])).toEqual([]);
    } finally { await q('UPDATE instagram_consent_settings SET opt_in_flow_id=NULL WHERE account_id=$1', [A]); }
  });

  it('a START is recorded once per message; a run that died in the step before is finished; without its message it does nothing', async () => {
    const start = await customer('whatsapp').write('START', at(60));
    const again = () => recordStart({ accountId: A, contactId: start.contact, messageId: start.id, interactiveReplyId: null }, 'whatsapp', false);
    // Opted out before, without a trace in the history of when.
    const optedOut = async () => { await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [start.contact]); await q('DELETE FROM contact_consent_events WHERE contact_id=$1', [start.contact]); };
    await q("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'consent_opt_in')", [A, start.id]);
    await optedOut();
    expect(await again()).toBe(true);
    expect(await out(start.contact, 'whatsapp')).toBe(false);
    await optedOut();
    expect(await again()).toBe(true);
    expect(await out(start.contact, 'whatsapp')).toBe(true);
    await q('DELETE FROM messages WHERE id=$1', [start.id]);
    expect(await again()).toBe(false);
  });

  it('a START whose worker died in its own step before still sends the webhooks after it', async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    const start = await customer('whatsapp').write('START', at(60));
    await q("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'consent_opt_in')", [A, start.id]);
    expect(await run(await claim())).toBeUndefined();
    expect((await q("SELECT stage FROM inbound_action_steps WHERE message_id=$1 AND status='completed'", [start.id])).map((row) => row.stage))
      .toEqual(expect.arrayContaining(['consent_opt_in', 'conversation_webhook', 'message_webhook']));
  });

  // Lock order: the same moment from two sides, never a deadlock.
  it('an edit while the chat is cleared does not deadlock with the removal of its messages', async () => {
    const c = customer('whatsapp'), message = await c.write('hello', at(60));
    await run(await claim());
    await requestChatDelete(me, message.chat, 'clear');
    const removal = new pg.Client({ connectionString: ownerUrl });
    await removal.connect();
    try {
      await removal.query('BEGIN');
      await removal.query('DELETE FROM jobs WHERE dedupe_key=$1', [`inbound:${message.id}`]);
      const edited = c.edit(message, 'Tomorrow', at(30));
      await Promise.race([edited, new Promise((resolve) => setTimeout(resolve, 500))]);
      await removal.query('DELETE FROM messages WHERE id=$1', [message.id]);
      await removal.query('COMMIT');
      await expect(edited).resolves.toBeUndefined();
    } finally { await removal.end(); }
  });

  it.each(['inbox', 'API', 'scheduled reply'])('hiding a message while its Instagram send is settled does not deadlock: %s', async (kind) => {
    const c = customer('instagram'), chat = (await c.write('hello', at(60))).chat;
    const send = async () => {
      if (kind === 'inbox') return sendInstagramFromComposer({ accountId: A, userId: user, conversationId: chat, messageType: 'text', contentText: 'Hi', mediaUrl: null });
      if (kind === 'API') return sendApiConversationText({ db: createAdminClient({ accountId: A, role: 'owner' }), accountId: A, keyId: 'key', conversationId: chat, text: 'Hi', idempotencyKey: null });
      await q("INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at) VALUES($1,$2,'instagram',$3,'Hi',now() - interval '1 minute')", [A, chat, user]);
      return runScheduledReplies(A);
    };
    // The send's last transaction stays open for a moment once its message is marked sent.
    await q(`CREATE OR REPLACE FUNCTION slow_settle() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='sent' AND OLD.status='sending' THEN PERFORM pg_sleep(1); END IF; RETURN NEW; END $$`);
    await q('CREATE TRIGGER slow_settle AFTER UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION slow_settle()');
    try {
      const sent = send();
      const settling = async () => (await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep'")).length > 0;
      await vi.waitFor(async () => expect(await settling()).toBe(true), { timeout: 20_000, interval: 20 });
      const [{ id }] = await q("SELECT id FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [chat]);
      await expect(withTenant(me, (tx) => hideMessage(tx, me, id))).resolves.toBe('hidden');
      await sent;
      expect((await q('SELECT status FROM messages WHERE id=$1', [id]))[0].status).toBe('sent');
    } finally { await q('DROP TRIGGER slow_settle ON messages'); await q('DROP FUNCTION slow_settle()'); }
  });
});
