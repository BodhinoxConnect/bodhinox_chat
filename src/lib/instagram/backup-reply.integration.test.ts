// igp-c on a real PostgreSQL: a comment trigger's backup public reply. Proves: it is posted only when Meta refuses the
// DM because of the person, at most once per comment (re-runs and unclear results included), never for our own blocks,
// throttles or unclear DMs, inside the account's own limits (igp-b) and the workspace, with the trigger's own text; and
// that with the switch off nothing changes. Meta is never called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { startCommentFlow } from '@/lib/flows/engine';
import { runPrivateReplyStep } from '@/lib/flows/engine/send';
import type { FlowNodeRow, FlowRunRow } from '@/lib/flows/types';
import { PRIVATE_REPLY_WINDOW_MS, postCommentPublicReply, runPrivateReply, sendCommentPrivateReply } from './private-reply';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED: 'true',
};
const A = { accountId: randomUUID(), userId: randomUUID(), ig: '' };
const B = { accountId: randomUUID(), userId: randomUUID(), ig: '' };
type Workspace = typeof A;
const seed = String(Date.now()).slice(-9);
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
const BACKUP = { post_scope: 'any', public_replies: ['Please message us'], public_reply_when: 'dm_refused' };
const DM_TEXT = 'Your link';
const NODES = [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'pr' } },
  { node_key: 'pr', node_type: 'ig_private_reply', config: { text: DM_TEXT, next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];
let owner: pg.Client;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (code: number, subcode?: number, status = 400) => () => json(status, { error: { message: 'refused', code, error_subcode: subcode } });
/** Graph stub: `dm` and `reply` answer the private reply and the public reply (default: accepted). */
function graph(answers: { dm?: () => Response; reply?: () => Response } = {}) {
  const dms: unknown[] = [], replies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input), body = JSON.parse(String(init?.body ?? '{}'));
    if (url.includes('/replies')) { replies.push(body); return answers.reply?.() ?? json(200, { id: next('179') }); }
    if (url.includes('/messages')) { dms.push(body); return answers.dm?.() ?? json(200, { message_id: `mid.${randomUUID()}` }); }
    return json(404, { error: { message: 'unexpected', code: 100 } });
  }));
  return { dms, replies };
}

async function addFlow(w: Workspace, trigger: Record<string, unknown>, extra: unknown[] = []): Promise<string> {
  const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope)
    VALUES($1,$2,'Backup reply','ig_comment',$3,$4,'start','instagram') RETURNING id`, [w.accountId, w.userId, trigger, JSON.stringify(extra)])).rows[0].id as string;
  const version = (await owner.query(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,'ig_comment',$3,$4,'start','{}'::jsonb,'instagram',$5,$6) RETURNING id`,
    [w.accountId, flow, trigger, JSON.stringify(extra), JSON.stringify(NODES), w.userId])).rows[0].id as string;
  await owner.query("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  return flow;
}
async function addComment(w: Workspace, media = next('17')): Promise<{ id: string; commentId: string }> {
  const commentId = next('18');
  const id = (await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status)
    VALUES($1,$2,$3,$4,$5,'queued') RETURNING id`, [w.accountId, w.ig, commentId, media, next('7')])).rows[0].id as string;
  return { id, commentId };
}
const start = (w: Workspace, eventId: string, flowId: string, trigger?: number) => withJobScope({ accountId: w.accountId, role: 'owner' }, () =>
  startCommentFlow({ accountId: w.accountId, eventId, flowId, ...(trigger === undefined ? {} : { trigger }) }));
const eventOf = async (id: string) => (await owner.query(
  'SELECT private_reply_status AS status, public_reply_id, public_reply_at, flow_run_id FROM instagram_comment_events WHERE id=$1', [id])).rows[0] as
  { status: string; public_reply_id: string | null; public_reply_at: Date | null; flow_run_id: string };
const runOf = async (eventId: string) => (await owner.query('SELECT * FROM flow_runs WHERE id=$1', [(await eventOf(eventId)).flow_run_id])).rows[0] as FlowRunRow & { end_reason: string | null };
const logOf = async (eventId: string) => (await owner.query(
  `SELECT event_type, payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type IN ('message_sent','error','limit_reached') ORDER BY created_at, id`,
  [(await eventOf(eventId)).flow_run_id])).rows;
const intents = async (w: Workspace, commentId: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${w.accountId}:ig-comment-reply:${commentId}`])).rows.map((r) => r.status as string);
/** Runs the private reply step again, as a re-run after a crash would: the run is active and has not moved. */
async function rerun(w: Workspace, eventId: string, vars: Record<string, unknown> = {}) {
  await owner.query("UPDATE flow_runs SET status='active', ended_at=NULL, end_reason=NULL, vars=vars || $2::jsonb WHERE id=$1",
    [(await eventOf(eventId)).flow_run_id, JSON.stringify(vars)]);
  const run = await runOf(eventId);
  await withJobScope({ accountId: w.accountId, role: 'owner' }, () => runPrivateReplyStep(databaseAdmin(), run, NODES[1] as unknown as FlowNodeRow));
}
/** A run held by the trigger's reply delay: started, nothing sent yet. */
async function held(w: Workspace, trigger: Record<string, unknown> = BACKUP) {
  const event = await addComment(w);
  expect(await start(w, event.id, await addFlow(w, { ...trigger, reply_delay_seconds: 60 }))).toBe('started');
  return event;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('backup public reply on PostgreSQL (igp-c)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const w of [A, B]) {
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Backup reply test','test-only-hash')", [w.userId, `${w.userId}@example.invalid`]);
      await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Backup reply',$2)", [w.accountId, w.userId]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [w.accountId, w.userId]);
      w.ig = (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [w.accountId, next('81'), encrypt('test-only-ig-token'),
        ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], w.userId])).rows[0].id;
    }
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      const accounts = [A.accountId, B.accountId];
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[A.userId, B.userId]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('posts one backup when Meta refuses the DM; the run ends as it did before', async () => {
    const meta = graph({ dm: refusal(551) });
    const event = await addComment(A);
    expect(await start(A, event.id, await addFlow(A, BACKUP))).toBe('started');
    expect(meta.dms).toHaveLength(1);
    expect(meta.replies).toEqual([{ message: 'Please message us' }]);
    expect(await eventOf(event.id)).toMatchObject({ status: 'rejected', public_reply_id: expect.stringMatching(/^\d+$/) });
    expect(await runOf(event.id)).toMatchObject({ status: 'failed', end_reason: 'private_reply_rejected' });
    expect(await logOf(event.id)).toEqual([
      { event_type: 'message_sent', payload: { node_type: 'ig_backup_reply' } },
      { event_type: 'error', payload: { reason: 'private_reply_rejected' } },
    ]);
  });

  it('posts nothing when the DM is sent', async () => {
    const meta = graph();
    const event = await addComment(A);
    await start(A, event.id, await addFlow(A, BACKUP));
    expect(meta.dms).toHaveLength(1);
    expect(meta.replies).toEqual([]);
    expect((await eventOf(event.id)).status).toBe('sent');
  });

  it('a trigger set to always replies at the start and adds nothing after a refusal', async () => {
    const meta = graph({ dm: refusal(551) });
    for (const trigger of [{ post_scope: 'any', public_replies: ['Check your DMs'] }, { ...BACKUP, public_replies: ['Check your DMs'], public_reply_when: 'always' }]) {
      meta.replies.length = 0;
      const event = await addComment(A);
      await start(A, event.id, await addFlow(A, trigger));
      expect(meta.replies).toEqual([{ message: 'Check your DMs' }]);
      expect((await runOf(event.id)).vars).not.toHaveProperty('ig_backup_reply');
    }
  });

  it('uses the extra trigger that matched, and that one only', async () => {
    const meta = graph({ dm: refusal(10, 2018108) });
    const flow = await addFlow(A, { post_scope: 'any', public_replies: ['Primary'] },
      [{ trigger_type: 'ig_comment', config: { ...BACKUP, include_keywords: ['x'], public_replies: ['Extra'] } }]);
    const event = await addComment(A);
    await start(A, event.id, flow, 1);
    expect(meta.replies).toEqual([{ message: 'Extra' }]);
  });

  it.each([
    ['a blocked contact', 'UPDATE contacts SET blocked_at=now() WHERE id=$1'],
    ['a contact who unsubscribed on Instagram', 'UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1'],
  ])('never for %s: no DM is tried and nothing is posted', async (_name, sql) => {
    const meta = graph({ dm: refusal(551) });
    const event = await held(A);
    await owner.query(sql, [(await runOf(event.id)).contact_id]);
    await rerun(A, event.id);
    expect(meta).toEqual({ dms: [], replies: [] });
    expect(await runOf(event.id)).toMatchObject({ status: 'failed', end_reason: 'private_reply_rejected' });
  });

  it('never for an expired comment or one held back by the owner’s hourly limit', async () => {
    const meta = graph({ dm: refusal(551) });
    const old = await held(A);
    await owner.query('UPDATE instagram_comment_events SET received_at=$2 WHERE id=$1', [old.id, new Date(Date.now() - PRIVATE_REPLY_WINDOW_MS - 60_000)]);
    await rerun(A, old.id);
    expect(await runOf(old.id)).toMatchObject({ end_reason: 'private_reply_expired' });

    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=1 WHERE id=$1', [B.ig]);
    try {
      await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,private_reply_status,private_reply_at)
        VALUES($1,$2,$3,'sent',now())`, [B.accountId, B.ig, next('18')]);
      const limited = await addComment(B);
      await start(B, limited.id, await addFlow(B, BACKUP));
      expect(await runOf(limited.id)).toMatchObject({ status: 'active' });
      expect((await eventOf(limited.id)).status).toBe('queued');
    } finally {
      await owner.query('UPDATE instagram_accounts SET dm_hourly_limit=NULL WHERE id=$1', [B.ig]);
    }
    expect(meta).toEqual({ dms: [], replies: [] });
  });

  it('never for a throttle, a code off the list, an unclear DM or an expired token', async () => {
    for (const [dm, status] of [
      [refusal(551, undefined, 429), 'queued'], [refusal(4), 'queued'], [refusal(100), 'rejected'], [refusal(10), 'rejected'],
      [() => { throw new TypeError('network'); }, 'unknown'], [() => json(500, { error: { message: 'x', code: 551 } }), 'unknown'],
      [refusal(190), 'rejected'],
    ] as Array<[() => Response, string]>) {
      const meta = graph({ dm });
      const event = await addComment(A);
      await start(A, event.id, await addFlow(A, BACKUP));
      expect((await eventOf(event.id)).status).toBe(status);
      expect(meta.dms).toHaveLength(1);
      expect(meta.replies).toEqual([]);
      expect(await intents(A, event.commentId)).toEqual([]);
      await owner.query("UPDATE instagram_accounts SET status='active' WHERE id=$1", [A.ig]);
    }
  });

  it('a throttled DM that Meta then refuses gets its backup on the later try', async () => {
    let first = true;
    const meta = graph({ dm: () => (first ? (first = false, refusal(4)()) : refusal(551)()) });
    const event = await addComment(A);
    await start(A, event.id, await addFlow(A, BACKUP));
    expect(meta.replies).toEqual([]);
    await rerun(A, event.id);
    expect(meta.dms).toHaveLength(2);
    expect(meta.replies).toEqual([{ message: 'Please message us' }]);
  });

  it('a re-run after a crash never posts a second reply', async () => {
    const meta = graph({ dm: refusal(551) });
    const event = await addComment(A);
    await start(A, event.id, await addFlow(A, BACKUP));
    // Crashed after the backup, before the run ended.
    await rerun(A, event.id);
    expect(meta).toMatchObject({ dms: [{}], replies: [{}] });
    // Crashed earlier still, before anything was recorded on the comment: Meta refuses the DM again, the intent holds the reply.
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued', public_reply_id=NULL WHERE id=$1", [event.id]);
    await rerun(A, event.id);
    expect(meta.dms).toHaveLength(2);
    expect(meta.replies).toHaveLength(1);
    expect(await intents(A, event.commentId)).toEqual(['accepted']);
  });

  it.each([['queued', 0], ['done', 0], ['unknown', 0], ['failed', 1]])('a reply from the Moderate page that is %s: %i backup replies', async (status, posted) => {
    const meta = graph({ dm: refusal(551) });
    const media = next('17'), event = await addComment(A, media);
    const action = (w: Workspace, commentId: string, kind: string, to: string) => owner.query(`INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,reply_text,status)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [w.accountId, w.ig, media, commentId, kind, kind === 'reply' ? 'From a person' : null, to]);
    await action(A, event.commentId, 'reply', status);
    // Not a reply to this comment in this workspace.
    await action(A, event.commentId, 'hide', 'done');
    await action(A, next('18'), 'reply', 'done');
    await action(B, event.commentId, 'reply', 'done');
    await start(A, event.id, await addFlow(A, BACKUP));
    expect(meta.replies).toHaveLength(posted);
    expect(await intents(A, event.commentId)).toHaveLength(posted);
    expect(await runOf(event.id)).toMatchObject({ status: 'failed', end_reason: 'private_reply_rejected' });
  });

  it('an unclear backup is logged and never posted again', async () => {
    const meta = graph({ dm: refusal(551), reply: () => { throw new TypeError('network'); } });
    const event = await addComment(A);
    await start(A, event.id, await addFlow(A, BACKUP));
    expect(await logOf(event.id)).toEqual([
      { event_type: 'error', payload: { reason: 'backup_reply_unknown' } }, { event_type: 'error', payload: { reason: 'private_reply_rejected' } },
    ]);
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [event.id]);
    await rerun(A, event.id);
    expect(meta.dms).toHaveLength(2);
    expect(meta.replies).toHaveLength(1);
    expect(await intents(A, event.commentId)).toEqual(['unknown']);
    expect(await runOf(event.id)).toMatchObject({ status: 'failed', end_reason: 'private_reply_rejected' });
  });

  it('an error after Meta accepted the backup is logged as unclear, not failed, and nothing is posted again', async () => {
    const meta = graph({ dm: refusal(551) });
    const event = await addComment(A);
    const flow = await addFlow(A, BACKUP);
    const name = `test_igpc_${seed}`;
    await owner.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$`);
    try {
      await owner.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON instagram_comment_events FOR EACH ROW
        WHEN (NEW.id='${event.id}' AND NEW.public_reply_id IS NOT NULL) EXECUTE FUNCTION ${name}()`);
      await start(A, event.id, flow);
    } finally {
      await owner.query(`DROP FUNCTION ${name}() CASCADE`);
    }
    expect(meta.replies).toHaveLength(1);
    expect(await logOf(event.id)).toEqual([
      { event_type: 'error', payload: { reason: 'backup_reply_unknown' } }, { event_type: 'error', payload: { reason: 'private_reply_rejected' } },
    ]);
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [event.id]);
    await rerun(A, event.id);
    expect(meta.replies).toHaveLength(1);
    expect(await intents(A, event.commentId)).toEqual(['accepted']);
  });

  it('obeys the account’s own limits for public replies (igp-b)', async () => {
    const meta = graph({ dm: refusal(551) });
    vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
    const media = next('17');
    await owner.query(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,private_reply_status,public_reply_at)
      VALUES($1,$2,$3,$4,'no_rule',now())`, [A.accountId, A.ig, next('18'), media]);
    try {
      for (const [column, reason] of [['public_reply_post_limit', 'capped_post'], ['public_reply_hourly_limit', 'capped_hour']]) {
        await owner.query(`UPDATE instagram_accounts SET public_reply_post_limit=NULL, public_reply_hourly_limit=NULL WHERE id=$1`, [A.ig]);
        await owner.query(`UPDATE instagram_accounts SET ${column}=1 WHERE id=$1`, [A.ig]);
        const event = await addComment(A, media);
        await start(A, event.id, await addFlow(A, BACKUP));
        expect(await logOf(event.id)).toEqual([
          { event_type: 'limit_reached', payload: { reason: `backup_reply_${reason}` } }, { event_type: 'error', payload: { reason: 'private_reply_rejected' } },
        ]);
        expect(await intents(A, event.commentId)).toEqual([]);
      }
      expect(meta.replies).toEqual([]);
    } finally {
      await owner.query('UPDATE instagram_accounts SET public_reply_post_limit=NULL, public_reply_hourly_limit=NULL WHERE id=$1', [A.ig]);
    }
  });

  it('posts the pinned version’s own text: no run variable or later edit reaches it', async () => {
    const meta = graph({ dm: refusal(551) });
    const event = await held(A, { ...BACKUP, public_replies: ['Hi {{vars.secret}}'] });
    const { flow_id } = await runOf(event.id);
    await owner.query('UPDATE flows SET trigger_config=$2 WHERE id=$1', [flow_id, { ...BACKUP, public_replies: ['Edited later'] }]);
    await rerun(A, event.id, { secret: 'customer text' });
    expect(meta.replies).toEqual([{ message: 'Hi {{vars.secret}}' }]);

    // A step that overwrote the variable, or an index past the triggers: nothing is posted.
    for (const value of ['customer text', 7]) {
      const other = await held(A);
      await rerun(A, other.id, { ig_backup_reply: value });
      expect(await runOf(other.id)).toMatchObject({ end_reason: 'private_reply_rejected' });
      expect(await intents(A, other.commentId)).toEqual([]);
    }
    expect(meta.replies).toHaveLength(1);
  });

  it('takes its wording in turn, still one reply per comment, also when the result is unclear (v3.3-a)', async () => {
    vi.stubEnv('IG_PUBLIC_REPLY_V2_ENABLED', 'true');
    const trigger = { ...BACKUP, public_replies: ['Please message us', 'Send us a message'] };
    const meta = graph({ dm: refusal(551) });
    for (let i = 0; i < 3; i++) {
      const event = await held(A, trigger);
      await rerun(A, event.id);
      // The step again, as after a crash: Meta may have been asked, so nothing more is posted.
      await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [event.id]);
      await rerun(A, event.id);
      expect(await intents(A, event.commentId)).toEqual(['accepted']);
    }
    expect(meta.replies.map((r) => (r as { message: string }).message)).toEqual(['Please message us', 'Send us a message', 'Please message us']);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const unclear = graph({ dm: refusal(551), reply: () => json(500, { error: { message: 'x', code: 2 } }) });
    const event = await held(A, trigger);
    for (let i = 0; i < 2; i++) await rerun(A, event.id);
    expect(unclear.replies).toEqual([{ message: 'Send us a message' }]);
    expect(await intents(A, event.commentId)).toEqual(['unknown']);
  });

  it('stays inside its workspace', async () => {
    const meta = graph({ dm: refusal(551) });
    const theirs = await addComment(A);
    expect(await postCommentPublicReply(B.accountId, theirs.id, 'Please message us')).toBe('unavailable');
    const mine = await held(B);
    await rerun(B, mine.id, { ig_comment_event_id: theirs.id });
    expect(meta).toEqual({ dms: [], replies: [] });
    expect(await eventOf(theirs.id)).toMatchObject({ status: 'queued', public_reply_id: null, public_reply_at: null });
  });

  it('a legacy comment rule has no backup: the refusal is recorded and nothing is posted', async () => {
    const meta = graph({ dm: refusal(551) });
    const event = await addComment(A);
    await owner.query(`WITH r AS (INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id)
      VALUES($1,$2,ARRAY['price'],'Rule reply',$3) RETURNING id) UPDATE instagram_comment_events SET rule_id=(SELECT id FROM r) WHERE id=$4`,
    [A.accountId, A.ig, A.userId, event.id]);
    await runPrivateReply(A.accountId, { eventId: event.id });
    expect(meta.dms).toHaveLength(1);
    expect(meta.replies).toEqual([]);
    expect((await eventOf(event.id)).status).toBe('rejected');
  });

  it('with the switch off a refusal is a plain rejection and a backup trigger posts nothing', async () => {
    vi.stubEnv('INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED', '');
    const meta = graph({ dm: refusal(551) });
    const event = await addComment(A);
    await start(A, event.id, await addFlow(A, BACKUP));
    expect(meta.dms).toHaveLength(1);
    expect((await runOf(event.id)).vars).not.toHaveProperty('ig_backup_reply');
    expect(await logOf(event.id)).toEqual([{ event_type: 'error', payload: { reason: 'private_reply_rejected' } }]);

    // An ordinary trigger still replies at the start, once.
    const always = await addComment(A);
    await start(A, always.id, await addFlow(A, { post_scope: 'any', public_replies: ['Check your DMs'] }));
    expect(meta.replies).toEqual([{ message: 'Check your DMs' }]);
    meta.replies.length = 0;

    // Switched off while the run waited: its variable is there, and is ignored.
    vi.stubEnv('INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED', 'true');
    const waiting = await held(A);
    expect((await runOf(waiting.id)).vars).toMatchObject({ ig_backup_reply: 0 });
    vi.stubEnv('INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED', '');
    const run = await runOf(waiting.id);
    expect(await sendCommentPrivateReply({ accountId: A.accountId, eventId: waiting.id, runId: run.id, text: DM_TEXT })).toBe('rejected');
    await owner.query("UPDATE instagram_comment_events SET private_reply_status='queued' WHERE id=$1", [waiting.id]);
    await rerun(A, waiting.id);
    expect(meta.replies).toEqual([]);
  });
});
