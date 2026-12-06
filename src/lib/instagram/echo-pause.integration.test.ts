// Instagram Phase 2 parity on a real PostgreSQL: a person replying from the
// Instagram app pauses automated replies on that conversation for
// APP_REPLY_PAUSE_MINUTES; our own sends (stored by our sender, or a comment
// private reply known by its outbound intent) never do. A replayed webhook
// queues nothing more and a re-run check sets the same end. Workspace B can
// never pause workspace A's conversation. A typed story reply reaches the
// inbound actions as a story_reply with its text.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { storeInstagramSentMessage } from '@/lib/channels/sender';
import { persistInstagramWebhook } from './webhook';
import { processInstagramWebhookJob } from './process-webhook';
import { APP_REPLY_PAUSE_MINUTES, ECHO_PAUSE_CHECK_DELAY_MS, INSTAGRAM_ECHO_PAUSE_JOB, runEchoPauseCheck } from './echo-pause';

const webhook = vi.hoisted(() => ({ dispatch: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: webhook.dispatch }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const igUserA = `84${seed}`, igUserB = `85${seed}`;
let owner: pg.Client;
const receipts: string[] = [];
let n = 0;

const env = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
};
const igsid = () => `6${seed}${String(++n).padStart(3, '0')}`;

async function deliver(body: Record<string, unknown>): Promise<string> {
  const raw = JSON.stringify(body);
  const receiptId = await persistInstagramWebhook(raw, body);
  receipts.push(receiptId);
  await processInstagramWebhookJob({ receiptId });
  return receiptId;
}
const entry = (accountIgId: string, messaging: unknown[]) => ({ object: 'instagram', entry: [{ id: accountIgId, time: Date.now(), messaging }] });
const dm = (from: string, to: string, mid: string, text: string, extra: Record<string, unknown> = {}, at = Date.now() - 1000) =>
  ({ sender: { id: from }, recipient: { id: to }, timestamp: at, message: { mid, text, ...extra } });

/** A customer thread on workspace A's account: returns the conversation id. */
async function thread(user: string): Promise<string> {
  await deliver(entry(igUserA, [dm(user, igUserA, `mid-${user}-in`, 'question')]));
  return (await owner.query(`SELECT c.id FROM conversations c JOIN contact_channel_identities i
    ON i.account_id=c.account_id AND i.contact_id=c.contact_id AND i.instagram_account_id=c.instagram_account_id
    WHERE i.account_id=$1 AND i.external_id=$2 AND c.channel='instagram'`, [accountA, user])).rows[0].id;
}
const echoJobs = async (conversationId: string) => (await owner.query(
  `SELECT tenant_id::text, payload, run_at, created_at FROM jobs WHERE type=$1 AND payload->>'conversationId'=$2`,
  [INSTAGRAM_ECHO_PAUSE_JOB, conversationId])).rows as { tenant_id: string; payload: Record<string, unknown>; run_at: Date; created_at: Date }[];
const pauseOf = async (conversationId: string) => (await owner.query(
  'SELECT bot_paused, bot_paused_until, bot_paused_by FROM conversations WHERE id=$1', [conversationId])).rows[0] as
  { bot_paused: boolean; bot_paused_until: Date | null; bot_paused_by: string | null };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram app reply pause on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Echo test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Echo A',$2),($3,'Echo B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    const scopes = ['instagram_business_basic', 'instagram_business_manage_messages'];
    for (const [accountId, userId, igUserId] of [[accountA, ownerA, igUserA], [accountB, ownerB, igUserB]])
      await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'shop',$3,$4,$5)`, [accountId, igUserId, encrypt('test-only-ig-token'), scopes, userId]);
  });
  beforeEach(() => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a reply typed in the Instagram app pauses automated replies for the set time, once, even on a replayed webhook', async () => {
    const user = igsid();
    const conversationId = await thread(user);
    const sentAt = Date.now() - 2000;
    const body = entry(igUserA, [dm(igUserA, user, `mid-${user}-app`, 'answer from the app', { is_echo: true }, sentAt)]);
    const receipt = await deliver(body);
    const [job, ...more] = await echoJobs(conversationId);
    expect(more).toEqual([]);
    expect(job).toMatchObject({ tenant_id: accountA, payload: { accountId: accountA, conversationId, messageId: `mid-${user}-app` } });
    expect(new Date(job.run_at).getTime() - new Date(job.created_at).getTime()).toBeGreaterThanOrEqual(ECHO_PAUSE_CHECK_DELAY_MS - 5_000);
    // Replays: the same receipt processed again, and the same echo in a new delivery. Nothing more is queued.
    await processInstagramWebhookJob({ receiptId: receipt });
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-app`, 'answer from the app', { is_echo: true }, sentAt + 1)]));
    expect(await echoJobs(conversationId)).toHaveLength(1);
    expect((await pauseOf(conversationId)).bot_paused).toBe(false);

    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('paused');
    const paused = await pauseOf(conversationId);
    expect(paused.bot_paused).toBe(true);
    expect(paused.bot_paused_by).toBeNull();
    expect(new Date(paused.bot_paused_until!).getTime()).toBe(sentAt + APP_REPLY_PAUSE_MINUTES * 60_000);
    // A re-run (a retried job) sets the same end.
    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('paused');
    expect(new Date((await pauseOf(conversationId)).bot_paused_until!).getTime()).toBe(sentAt + APP_REPLY_PAUSE_MINUTES * 60_000);
    // A check that runs after the pause would have ended does nothing.
    await owner.query('UPDATE conversations SET bot_paused=false, bot_paused_until=NULL WHERE id=$1', [conversationId]);
    expect(await runEchoPauseCheck(accountA, job.payload, new Date(sentAt + (APP_REPLY_PAUSE_MINUTES + 1) * 60_000))).toBe('expired');
    expect((await pauseOf(conversationId)).bot_paused).toBe(false);
  });

  it('our own send never pauses: stored before its echo (nothing queued) or after it (the check finds our row)', async () => {
    const user = igsid();
    const conversationId = await thread(user);
    const store = (mid: string) => withTenant({ accountId: accountA, role: 'owner' }, (tx) => storeInstagramSentMessage(tx, {
      accountId: accountA, conversationId, senderType: 'bot', senderId: null, contentType: 'text', contentText: 'AI answer', messageId: mid,
    }), getWorkerPrisma());
    // Our row first: the echo inserts nothing and queues nothing.
    await store(`mid-${user}-ours-1`);
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-ours-1`, 'AI answer', { is_echo: true })]));
    expect(await echoJobs(conversationId)).toEqual([]);
    // The echo first (the race): a check is queued, our sender then claims the row, and the check finds our send.
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-ours-2`, 'AI answer', { is_echo: true })]));
    const [job] = await echoJobs(conversationId);
    expect(await store(`mid-${user}-ours-2`)).toEqual(expect.any(String));
    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('own_send');
    expect((await pauseOf(conversationId)).bot_paused).toBe(false);
  });

  it('a comment private reply (no message row of ours) is known by its outbound intent and never pauses', async () => {
    const user = igsid();
    const conversationId = await thread(user);
    await owner.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3::jsonb)`,
      [accountA, `${accountA}:ig_private_reply:c${seed}${n}`, JSON.stringify({ messageId: `mid-${user}-pr`, recipientId: user })]);
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-pr`, 'Thanks for your comment', { is_echo: true })]));
    const [job] = await echoJobs(conversationId);
    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('own_send');
    expect((await pauseOf(conversationId)).bot_paused).toBe(false);
  });

  it('never shortens a pause until resumed or a longer timed pause', async () => {
    const user = igsid();
    const conversationId = await thread(user);
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-app`, 'on it', { is_echo: true })]));
    const [job] = await echoJobs(conversationId);
    await owner.query('UPDATE conversations SET bot_paused=true, bot_paused_until=NULL, bot_paused_by=$2 WHERE id=$1', [conversationId, ownerA]);
    // The reset trigger would turn a plain write into "until resumed"; this one already is.
    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('paused');
    expect(await pauseOf(conversationId)).toEqual({ bot_paused: true, bot_paused_until: null, bot_paused_by: ownerA });
    const later = new Date(Date.now() + 1440 * 60_000);
    await owner.query("SELECT set_config('app.pause_explicit','on',false)");
    await owner.query('UPDATE conversations SET bot_paused=true, bot_paused_until=$2, bot_paused_by=$3 WHERE id=$1', [conversationId, later, ownerA]);
    await owner.query("SELECT set_config('app.pause_explicit','',false)");
    expect(await runEchoPauseCheck(accountA, job.payload)).toBe('paused');
    const kept = await pauseOf(conversationId);
    expect(new Date(kept.bot_paused_until!).getTime()).toBe(later.getTime());
    expect(kept.bot_paused_by).toBe(ownerA);
  });

  it("workspace B's check can never pause workspace A's conversation", async () => {
    const user = igsid();
    const conversationId = await thread(user);
    await deliver(entry(igUserA, [dm(igUserA, user, `mid-${user}-app`, 'from the app', { is_echo: true })]));
    const [job] = await echoJobs(conversationId);
    expect(await runEchoPauseCheck(accountB, { ...job.payload, accountId: accountB })).toBe('own_send');
    expect((await pauseOf(conversationId)).bot_paused).toBe(false);
    // An echo on B's account for A's customer finds no thread on B and queues nothing.
    await deliver(entry(igUserB, [dm(igUserB, user, `mid-${user}-b`, 'other shop', { is_echo: true })]));
    expect((await owner.query('SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND tenant_id=$2', [INSTAGRAM_ECHO_PAUSE_JOB, accountB])).rows[0].n).toBe(0);
  });

  it('a typed story reply reaches the inbound actions as a story_reply with its text; an emoji reaction is flagged', async () => {
    const user = igsid();
    const story = { reply_to: { story: { id: `st${seed}`, url: 'https://cdn.example/story.jpg' } } };
    await deliver(entry(igUserA, [
      dm(user, igUserA, `mid-${user}-story`, 'Is this in stock?', story),
      dm(user, igUserA, `mid-${user}-react`, '\u{1F60D}', story),
    ]));
    const rows = (await owner.query(`SELECT m.message_id, m.content_type, m.content_text, m.interactive_payload FROM messages m
      JOIN contact_channel_identities i ON i.account_id=m.account_id AND i.external_id=$2
      JOIN conversations c ON c.id=m.conversation_id AND c.contact_id=i.contact_id
      WHERE m.account_id=$1 ORDER BY m.message_id DESC`, [accountA, user])).rows;
    expect(rows).toMatchObject([
      { message_id: `mid-${user}-story`, content_type: 'story_reply', content_text: 'Is this in stock?', interactive_payload: { ig: { story: true } } },
      { message_id: `mid-${user}-react`, content_type: 'story_reply', interactive_payload: { ig: { story: true, reaction: true } } },
    ]);
    expect((rows[0].interactive_payload as { ig: Record<string, unknown> }).ig.reaction).toBeUndefined();
    const actions = (await owner.query(`SELECT payload FROM jobs WHERE type='inbound.actions' AND tenant_id=$1
      AND payload->>'metaMessageId'=$2`, [accountA, `mid-${user}-story`])).rows;
    expect(actions).toHaveLength(1);
    expect(actions[0].payload).toMatchObject({ contentType: 'story_reply', contentText: 'Is this in stock?' });
  });
});
