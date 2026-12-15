// v1.1-c on PostgreSQL: a reply the owner sends from the WhatsApp Business phone app
// (a new smb_message_echoes row at most 24 h old) pauses automated replies in that
// chat, in the echo's own transaction, until the echo's time plus the AI setting
// phone_app_pause_minutes (240 without a row). Redeliveries, history and old echoes
// never pause; a pause until resumed or a longer running pause is kept; another
// workspace's number changes nothing; Resume and expiry end it; a flow AI step
// waits through it and answers the next message after it. Meta and the model are
// not called (the flow AI turn is mocked); the database is real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import type { FlowAiOutcome, RunFlowAiReplyArgs } from '@/lib/ai/flow-reply';

const ai = vi.hoisted(() => ({
  run: vi.fn<(args: RunFlowAiReplyArgs) => Promise<FlowAiOutcome>>(),
}));
// The flow AI turn (model and send) is the only fake in the flow test.
vi.mock('@/lib/ai/flow-reply', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/flow-reply')>()),
  runFlowAiReply: ai.run,
  flowAiTurnStarted: async () => false,
}));
vi.mock('@/lib/webhooks/deliver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { handleCoexistenceChange, type CoexistenceContactResolver } from './coexistence-webhooks';
import { botRepliesPaused } from './bot-pause';
import { resumeAutomations } from '@/lib/inbox/automation-pause';
import { phoneAppReplyPaused } from '@/lib/ai/phone-app';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { handleFlowTimer } from '@/lib/flows/engine/control';
import { publishFlow } from '@/lib/flows/versions';
import { ALL_CAPABILITIES } from '@/lib/flows/node-registry';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const seed = String(Date.now()).slice(-8);
const businessDisplay = `1555${seed.slice(-7)}`;
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];
const all = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows;
const MIN = 60_000;

/** A connected number; coexistence (on the phone app) unless told otherwise. Returns its row id and phone number id. */
async function number(accountId: string, userId: string, coexistence = true) {
  const phoneNumberId = `86${seed}${++serial}`;
  const row = await one(
    `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at,coexistence_onboarded_at)
     VALUES($1,$2,$3,$4,$5,$6,'connected',now(),$7) RETURNING id`,
    [accountId, userId, phoneNumberId, `87${seed}${serial}`, encrypt('test-only-token'), encrypt('test-only-verify'), coexistence ? new Date() : null],
  );
  return { id: row.id as string, phoneNumberId };
}

/** Finds or creates the contact by phone (inbound's matching is covered by coexistence.integration.test.ts). */
const resolver = (accountId: string): CoexistenceContactResolver => async (userId, identity) => {
  const found = await one('SELECT id FROM contacts WHERE account_id=$1 AND phone=$2', [accountId, identity.phone]);
  if (found) return found.id;
  return (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [accountId, userId, identity.phone, 'Phone app customer'])).id;
};

const customerPhone = () => `9196${seed}${++serial}`;
const echoValue = (to: string, id: string, at: Date) => ({
  messaging_product: 'whatsapp',
  metadata: { display_phone_number: businessDisplay },
  message_echoes: [{ from: businessDisplay, to, id, timestamp: String(Math.floor(at.getTime() / 1000)), type: 'text', text: { body: 'Answered from the phone' } }],
});
/** Meta's timestamps are whole seconds. */
const second = (offsetMs: number) => new Date(Math.floor((Date.now() + offsetMs) / 1000) * 1000);
const echo = (accountId: string, phoneNumberId: string, to: string, id: string, at: Date) =>
  handleCoexistenceChange({ accountId, phoneNumberId, field: 'smb_message_echoes', value: echoValue(to, id, at) }, resolver(accountId));

async function thread(accountId: string, numberId: string, phone: string) {
  return one(
    `SELECT c.id, c.bot_paused, c.bot_paused_until, c.bot_paused_by, c.phone_app_reply_at, c.phone_app_paused_until,
            c.unread_count, c.status, c.ai_autoreply_disabled
       FROM conversations c JOIN contacts k ON k.id=c.contact_id
      WHERE c.account_id=$1 AND c.whatsapp_config_id=$2 AND k.phone=$3`, [accountId, numberId, phone]);
}
const lastSeen = async (numberId: string) => (await one('SELECT phone_app_last_seen_at AS t FROM whatsapp_config WHERE id=$1', [numberId])).t as Date | null;
const ms = (value: Date | null | undefined) => (value ? new Date(value).getTime() : null);
/** Sets a pause directly, the way the 5D writers do (the trigger keeps it only in an explicit transaction). */
const setPause = (conversationId: string, sql: string) =>
  q(`SELECT set_config('app.pause_explicit','on',true); UPDATE conversations SET ${sql} WHERE id='${conversationId}'`);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('phone-app reply pause on PostgreSQL (v1.1-c)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Phone app test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Phone app A',$2),($3,'Phone app B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, userA, B, userB]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a fresh echo stores the message and pauses the chat for 240 minutes without an AI setting', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    const at = second(-2 * MIN);
    expect(await echo(A, n.phoneNumberId, phone, `wamid.pa1${seed}`, at)).toMatchObject({ handled: true, messages: 1 });

    const row = await thread(A, n.id, phone);
    expect(row).toMatchObject({ bot_paused: true, bot_paused_by: null, ai_autoreply_disabled: false });
    expect(ms(row.bot_paused_until)).toBe(at.getTime() + 240 * MIN);
    expect(ms(row.phone_app_reply_at)).toBe(at.getTime());
    // The trigger kept the end time (the transaction was marked explicit), and it is the phone-app one.
    expect(ms(row.phone_app_paused_until)).toBe(ms(row.bot_paused_until));
    expect(ms(await lastSeen(n.id))).toBe(at.getTime());
    expect(Number(row.unread_count ?? 0)).toBe(0);
    expect(await all('SELECT sender_type, coexistence_origin FROM messages WHERE conversation_id=$1', [row.id]))
      .toEqual([{ sender_type: 'agent', coexistence_origin: 'echo' }]);
    // Nothing queued and nobody notified.
    expect(await all('SELECT type FROM jobs WHERE tenant_id=$1', [A])).toEqual([]);
    expect(await all('SELECT id FROM notifications WHERE account_id=$1', [A])).toEqual([]);
    expect(await phoneAppReplyPaused(A, row.id)).toBe(true);
  });

  it('uses the AI setting for the pause length, and a redelivery changes nothing', async () => {
    await q("INSERT INTO ai_configs(account_id,provider,model,key_mode,phone_app_pause_minutes) VALUES($1,'anthropic','claude-test','managed',30)", [A]);
    const n = await number(A, userA);
    const phone = customerPhone();
    const at = second(-MIN);
    await echo(A, n.phoneNumberId, phone, `wamid.pa2${seed}`, at);
    const first = await thread(A, n.id, phone);
    expect(ms(first.bot_paused_until)).toBe(at.getTime() + 30 * MIN);

    await q('UPDATE ai_configs SET phone_app_pause_minutes=1440 WHERE account_id=$1', [A]);
    expect(await echo(A, n.phoneNumberId, phone, `wamid.pa2${seed}`, at)).toMatchObject({ handled: true, messages: 0 });
    const again = await thread(A, n.id, phone);
    expect(ms(again.bot_paused_until)).toBe(ms(first.bot_paused_until));
    expect(ms(again.phone_app_reply_at)).toBe(ms(first.phone_app_reply_at));
    expect(ms(await lastSeen(n.id))).toBe(at.getTime());
    expect(await all('SELECT id FROM messages WHERE conversation_id=$1', [first.id])).toHaveLength(1);
    await q('UPDATE ai_configs SET phone_app_pause_minutes=240 WHERE account_id=$1', [A]);
  });

  it('a newer echo moves the pause forward; an older one arriving later never moves it back', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    const older = second(-30 * MIN), newer = second(-5 * MIN);
    await echo(A, n.phoneNumberId, phone, `wamid.pa3a${seed}`, older);
    expect(ms((await thread(A, n.id, phone)).bot_paused_until)).toBe(older.getTime() + 240 * MIN);
    await echo(A, n.phoneNumberId, phone, `wamid.pa3b${seed}`, newer);
    const moved = await thread(A, n.id, phone);
    expect(ms(moved.bot_paused_until)).toBe(newer.getTime() + 240 * MIN);
    expect(ms(moved.phone_app_reply_at)).toBe(newer.getTime());

    await echo(A, n.phoneNumberId, phone, `wamid.pa3c${seed}`, second(-20 * MIN));
    const kept = await thread(A, n.id, phone);
    expect(ms(kept.bot_paused_until)).toBe(newer.getTime() + 240 * MIN);
    expect(ms(kept.phone_app_paused_until)).toBe(newer.getTime() + 240 * MIN);
    expect(ms(kept.phone_app_reply_at)).toBe(newer.getTime());
    expect(ms(await lastSeen(n.id))).toBe(newer.getTime());
    expect(await all('SELECT id FROM messages WHERE conversation_id=$1', [kept.id])).toHaveLength(3);
  });

  it('history never pauses, including the media echoes that follow it', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    const at = second(-MIN);
    const stamp = String(Math.floor(at.getTime() / 1000));
    await handleCoexistenceChange({ accountId: A, phoneNumberId: n.phoneNumberId, field: 'history', value: {
      metadata: { display_phone_number: businessDisplay },
      history: [{ metadata: { phase: 0, chunk_order: 1, progress: 50 }, threads: [{ id: phone, messages: [
        { from: phone, id: `wamid.ph1${seed}`, timestamp: stamp, type: 'text', text: { body: 'Hello' } },
        { from: businessDisplay, to: phone, id: `wamid.ph2${seed}`, timestamp: stamp, type: 'text', text: { body: 'Hi from the app' } },
      ] }] }],
    } }, resolver(A));
    await handleCoexistenceChange({ accountId: A, phoneNumberId: n.phoneNumberId, field: 'history', value: {
      metadata: { display_phone_number: businessDisplay },
      message_echoes: [{ from: businessDisplay, to: phone, id: `wamid.ph3${seed}`, timestamp: stamp, type: 'image', image: { id: '7002', mime_type: 'image/jpeg' } }],
    } }, resolver(A));
    const row = await thread(A, n.id, phone);
    expect(await all('SELECT sender_type, coexistence_origin FROM messages WHERE conversation_id=$1 ORDER BY message_id', [row.id]))
      .toEqual([
        { sender_type: 'customer', coexistence_origin: 'history' },
        { sender_type: 'agent', coexistence_origin: 'history' },
        { sender_type: 'agent', coexistence_origin: 'history' },
      ]);
    expect(row).toMatchObject({ bot_paused: false, bot_paused_until: null, phone_app_reply_at: null, phone_app_paused_until: null });
    expect(await lastSeen(n.id)).toBeNull();
  });

  it('an echo older than 24 h is stored without pausing; one whose pause already ended only stamps the chat', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    const old = second(-25 * 60 * MIN);
    await echo(A, n.phoneNumberId, phone, `wamid.pa4a${seed}`, old);
    const row = await thread(A, n.id, phone);
    expect(row).toMatchObject({ bot_paused: false, phone_app_reply_at: null, phone_app_paused_until: null });
    expect(ms(await lastSeen(n.id))).toBe(old.getTime());
    expect(await all('SELECT id FROM messages WHERE conversation_id=$1', [row.id])).toHaveLength(1);

    const fiveHours = second(-5 * 60 * MIN);
    await echo(A, n.phoneNumberId, phone, `wamid.pa4b${seed}`, fiveHours);
    const stamped = await thread(A, n.id, phone);
    expect(stamped).toMatchObject({ bot_paused: false, phone_app_paused_until: null });
    expect(ms(stamped.phone_app_reply_at)).toBe(fiveHours.getTime());
  });

  it('keeps a pause until resumed and a longer manual pause; replaces an expired one', async () => {
    const n = await number(A, userA);
    // Paused until resumed by a member: untouched.
    const p1 = customerPhone();
    await echo(A, n.phoneNumberId, p1, `wamid.pa5a${seed}`, second(-26 * 60 * MIN)); // creates the thread, never pauses
    const t1 = await thread(A, n.id, p1);
    await setPause(t1.id, `bot_paused=true, bot_paused_until=NULL, bot_paused_by='${userA}'`);
    await echo(A, n.phoneNumberId, p1, `wamid.pa5b${seed}`, second(-MIN));
    expect(await thread(A, n.id, p1)).toMatchObject({ bot_paused: true, bot_paused_until: null, bot_paused_by: userA, phone_app_paused_until: null });

    // A running one-day manual pause: not shortened, keeps its author, not the phone-app pause.
    const p2 = customerPhone();
    await echo(A, n.phoneNumberId, p2, `wamid.pa5c${seed}`, second(-26 * 60 * MIN));
    const t2 = await thread(A, n.id, p2);
    const dayEnd = second(24 * 60 * MIN);
    await setPause(t2.id, `bot_paused=true, bot_paused_until='${dayEnd.toISOString()}', bot_paused_by='${userA}'`);
    const at = second(-MIN);
    await echo(A, n.phoneNumberId, p2, `wamid.pa5d${seed}`, at);
    const kept = await thread(A, n.id, p2);
    expect(kept).toMatchObject({ bot_paused: true, bot_paused_by: userA });
    expect(ms(kept.bot_paused_until)).toBe(dayEnd.getTime());
    expect(ms(kept.phone_app_paused_until)).toBe(at.getTime() + 240 * MIN);
    expect(await phoneAppReplyPaused(A, t2.id)).toBe(false);
    expect(await botRepliesPaused(A, t2.id)).toBe(true);

    // An expired timed pause is replaced by the phone-app one.
    const p3 = customerPhone();
    await echo(A, n.phoneNumberId, p3, `wamid.pa5e${seed}`, second(-26 * 60 * MIN));
    const t3 = await thread(A, n.id, p3);
    await setPause(t3.id, `bot_paused=true, bot_paused_until=now() - interval '1 hour', bot_paused_by='${userA}'`);
    const at3 = second(-MIN);
    await echo(A, n.phoneNumberId, p3, `wamid.pa5f${seed}`, at3);
    const replaced = await thread(A, n.id, p3);
    expect(replaced).toMatchObject({ bot_paused: true, bot_paused_by: null });
    expect(ms(replaced.bot_paused_until)).toBe(at3.getTime() + 240 * MIN);
    expect(await phoneAppReplyPaused(A, t3.id)).toBe(true);
  });

  it("changes nothing in another workspace, and nothing for a number that is not on the phone app", async () => {
    const nB = await number(B, userB);
    const phoneInB = customerPhone();
    await echo(B, nB.phoneNumberId, phoneInB, `wamid.pb0${seed}`, second(-26 * 60 * MIN));
    const snapshotB = async () => ({
      conversations: await all('SELECT id, bot_paused, bot_paused_until, phone_app_reply_at, phone_app_paused_until, updated_at FROM conversations WHERE account_id=$1 ORDER BY id', [B]),
      numbers: await all('SELECT id, phone_app_last_seen_at FROM whatsapp_config WHERE account_id=$1 ORDER BY id', [B]),
      messages: await all('SELECT id FROM messages WHERE account_id=$1 ORDER BY id', [B]),
    });
    const before = await snapshotB();
    const snapshotA = await all('SELECT id, bot_paused, updated_at FROM conversations WHERE account_id=$1 ORDER BY id', [A]);

    // B's phone number id sent as workspace A: refused, nothing changes anywhere.
    expect(await echo(A, nB.phoneNumberId, phoneInB, `wamid.pb1${seed}`, second(-MIN))).toEqual({ handled: false, contacts: 0, messages: 0 });
    expect(await snapshotB()).toEqual(before);
    expect(await all('SELECT id, bot_paused, updated_at FROM conversations WHERE account_id=$1 ORDER BY id', [A])).toEqual(snapshotA);

    // A fresh echo in A pauses only A's chat.
    const nA = await number(A, userA);
    await echo(A, nA.phoneNumberId, phoneInB, `wamid.pb2${seed}`, second(-MIN));
    expect((await thread(A, nA.id, phoneInB)).bot_paused).toBe(true);
    expect(await snapshotB()).toEqual(before);

    // An ordinary (non-coexistence) number in A: not handled, nothing stored or paused.
    const ordinary = await number(A, userA, false);
    const phone = customerPhone();
    expect(await echo(A, ordinary.phoneNumberId, phone, `wamid.pb3${seed}`, second(-MIN))).toEqual({ handled: false, contacts: 0, messages: 0 });
    expect(await thread(A, ordinary.id, phone)).toBeUndefined();
    expect(await lastSeen(ordinary.id)).toBeNull();
  });

  it('Resume ends the phone-app pause, and so does its end time passing', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    await echo(A, n.phoneNumberId, phone, `wamid.pa6a${seed}`, second(-10 * MIN));
    const row = await thread(A, n.id, phone);
    expect(await botRepliesPaused(A, row.id)).toBe(true);
    expect(await phoneAppReplyPaused(A, row.id)).toBe(true);

    await resumeAutomations(A, { conversationId: row.id, byUserId: userA });
    expect(await botRepliesPaused(A, row.id)).toBe(false);
    expect(await phoneAppReplyPaused(A, row.id)).toBe(false);

    // A newer reply from the phone pauses again; once its time has passed it reads as resumed and is cleared.
    await echo(A, n.phoneNumberId, phone, `wamid.pa6b${seed}`, second(-5 * MIN));
    expect(await phoneAppReplyPaused(A, row.id)).toBe(true);
    await setPause(row.id, "bot_paused_until=now() - interval '1 minute', phone_app_paused_until=now() - interval '1 minute'");
    expect(await botRepliesPaused(A, row.id)).toBe(false);
    expect((await thread(A, n.id, phone)).bot_paused).toBe(false);
    expect(await phoneAppReplyPaused(A, row.id)).toBe(false);
  });

  it('after Resume and a shorter setting, a new echo pauses again (the old, later end time does not block it)', async () => {
    await q('UPDATE ai_configs SET phone_app_pause_minutes=1440 WHERE account_id=$1', [A]);
    try {
      const n = await number(A, userA);
      const phone = customerPhone();
      await echo(A, n.phoneNumberId, phone, `wamid.pa8a${seed}`, second(-10 * MIN));
      const row = await thread(A, n.id, phone);
      expect(await phoneAppReplyPaused(A, row.id)).toBe(true);
      await resumeAutomations(A, { conversationId: row.id, byUserId: userA });
      expect(await botRepliesPaused(A, row.id)).toBe(false);

      await q('UPDATE ai_configs SET phone_app_pause_minutes=15 WHERE account_id=$1', [A]);
      const at = second(-MIN);
      await echo(A, n.phoneNumberId, phone, `wamid.pa8b${seed}`, at);
      const again = await thread(A, n.id, phone);
      expect(again.bot_paused).toBe(true);
      expect(ms(again.bot_paused_until)).toBe(at.getTime() + 15 * MIN);
      expect(ms(again.phone_app_paused_until)).toBe(at.getTime() + 15 * MIN);
      expect(await phoneAppReplyPaused(A, row.id)).toBe(true);
    } finally {
      await q('UPDATE ai_configs SET phone_app_pause_minutes=240 WHERE account_id=$1', [A]);
    }
  });

  it('a flow AI step waits through the phone-app pause and answers the next message after it', async () => {
    const n = await number(A, userA);
    const phone = customerPhone();
    const contactId = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, userA, phone, 'Flow customer'])).id as string;
    const conversationId = (await one("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id",
      [A, userA, contactId, n.id])).id as string;
    const flowId = randomUUID();
    await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
      VALUES($1,$2,$3,'Phone app flow','draft','keyword',$4,'start')`, [flowId, A, userA, JSON.stringify({ keywords: [`pa${seed}`] })]);
    for (const [key, type, cfg] of [
      ['start', 'start', { next_node_key: 'ask_ai' }],
      ['ask_ai', 'ai_reply', { use_knowledge: true, max_turns: 5, next_node_key: 'done', handoff_next: 'human' }],
      ['done', 'end', {}],
      ['human', 'handoff', {}],
    ] as const) {
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, flowId, key, type, JSON.stringify(cfg)]);
    }
    await withTenant({ accountId: A, userId: userA, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId, userId: userA, caps: ALL_CAPABILITIES }));
    const say = (text: string) => withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({
      accountId: A, userId: userA, contactId, conversationId,
      message: { kind: 'text', text, meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false,
    }));
    const answer = (text: string): FlowAiOutcome => ({ kind: 'answered', text, whatsappMessageId: `wamid.ai.${randomUUID()}`, score: 0.9, citations: [] });
    const runRow = () => one('SELECT status, current_node_key FROM flow_runs WHERE flow_id=$1', [flowId]);

    ai.run.mockResolvedValueOnce(answer('We open at 10.'));
    await say(`pa${seed}`);
    expect(await runRow()).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });
    expect(ai.run).toHaveBeenCalledTimes(1);

    // The owner answers from the phone: the next customer message is taken without an AI turn.
    await echo(A, n.phoneNumberId, phone, `wamid.pa7${seed}`, second(-MIN));
    expect(await say('and on Sunday?')).toMatchObject({ consumed: true });
    expect(ai.run).toHaveBeenCalledTimes(1);
    expect(await runRow()).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });

    // After the pause ends, the next message is answered by the step.
    await setPause(conversationId, "bot_paused_until=now() - interval '1 minute'");
    ai.run.mockResolvedValueOnce(answer('Sunday 10 to 4.'));
    await say('hello?');
    expect(ai.run).toHaveBeenCalledTimes(2);
    expect(await runRow()).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });
    expect((await all("SELECT event_type FROM flow_run_events WHERE flow_run_id=(SELECT id FROM flow_runs WHERE flow_id=$1) AND event_type='ai_replied'", [flowId]))).toHaveLength(2);
  });

  it('a flow AI step whose reply timeout falls inside the pause keeps waiting and answers after it (switch on)', async () => {
    vi.stubEnv('AI_ON_PHONE_APP_NUMBERS_ENABLED', 'true');
    try {
      const n = await number(A, userA);
      const phone = customerPhone();
      const contactId = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, userA, phone, 'Timer customer'])).id as string;
      const conversationId = (await one("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id",
        [A, userA, contactId, n.id])).id as string;
      const flowId = randomUUID();
      await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
        VALUES($1,$2,$3,'Phone app timer flow','draft','keyword',$4,'start')`, [flowId, A, userA, JSON.stringify({ keywords: [`pt${seed}`] })]);
      for (const [key, type, cfg] of [
        ['start', 'start', { next_node_key: 'ask_ai' }],
        ['ask_ai', 'ai_reply', { use_knowledge: true, max_turns: 5, next_node_key: 'done', handoff_next: 'human', timeout_minutes: 5, after_timeout: 'done' }],
        ['done', 'end', {}],
        ['human', 'handoff', {}],
      ] as const) {
        await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, flowId, key, type, JSON.stringify(cfg)]);
      }
      await withTenant({ accountId: A, userId: userA, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId, userId: userA, caps: ALL_CAPABILITIES }));
      const say = (text: string) => withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({
        accountId: A, userId: userA, contactId, conversationId,
        message: { kind: 'text', text, meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false,
      }));
      const answer = (text: string): FlowAiOutcome => ({ kind: 'answered', text, whatsappMessageId: `wamid.ai.${randomUUID()}`, score: 0.9, citations: [] });
      const runRow = () => one('SELECT id, status, current_node_key FROM flow_runs WHERE flow_id=$1', [flowId]);
      const timers = async (runId: string) => all("SELECT payload, run_at FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1 ORDER BY run_at", [runId]);

      ai.run.mockResolvedValueOnce(answer('We open at 10.'));
      await say(`pt${seed}`);
      const run = await runRow();
      expect(run).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });
      const [first] = await timers(run.id);
      expect(first).toBeDefined();

      // The owner answers from the phone; the 5-minute reply timeout fires inside the 240-minute pause.
      await echo(A, n.phoneNumberId, phone, `wamid.pt1${seed}`, second(-MIN));
      const pauseEnd = ms((await thread(A, n.id, phone)).bot_paused_until)!;
      const fired = await withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ accountId: A, ...first.payload }));
      expect(fired).toBe('stale');
      expect(await runRow()).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });
      const requeued = (await timers(run.id)).filter((t) => ms(t.run_at) !== ms(first.run_at));
      expect(requeued).toHaveLength(1);
      expect(requeued[0].payload).toMatchObject(first.payload);
      expect(ms(requeued[0].run_at)).toBe(pauseEnd + 5 * MIN);

      // After the pause ends, the next customer message is answered by the step.
      await setPause(conversationId, "bot_paused_until=now() - interval '1 minute'");
      ai.run.mockResolvedValueOnce(answer('Sunday 10 to 4.'));
      await say('and on Sunday?');
      expect(ai.run).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId }));
      expect(await runRow()).toMatchObject({ status: 'active', current_node_key: 'ask_ai' });
      expect(await all("SELECT 1 FROM flow_run_events WHERE flow_run_id=$1 AND event_type='ai_replied'", [run.id])).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
