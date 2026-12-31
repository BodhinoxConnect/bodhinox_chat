// Backlog 262 and 267 on a real PostgreSQL: automated sends of a limited Instagram account wait as queued work and go on by themselves,
// bursts are spaced out, nothing is sent twice or lost, no other account or workspace waits, and a person's own reply always goes.
// Meta is never called: fetch is stubbed.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resumePendingExecution, runAutomationsForTrigger } from '@/lib/automations/engine';
import { deliverInstagramBroadcast } from '@/lib/broadcasts/instagram';
import { loadInstagramTarget, sendInstagramText } from '@/lib/channels/sender';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { dispatchInboundToFlows, handleFlowTimer, startFlowById } from '@/lib/flows/engine';
import { applyInboundLifecycle } from '@/lib/inbox/lifecycle';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { JobHeldError } from '@/lib/jobs/queue';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { runAiCommentJob } from './ai-comments';
import { listInstagramAccounts } from './connection';
import { handlePrivateReplyJob, postCommentPublicReply, runPrivateReply } from './private-reply';
import { BLOCKED_PAUSE_MS, noteAccountLimit, RATE_PAUSE_MS, REPEATED_RATE_PAUSE_MS, SEND_BURST, SEND_GAP_MS, SendsPausedError, takeSendTurn } from './send-limits';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'INSTAGRAM_LIMIT_PROTECTION_ENABLED';
const ENV = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  APP_URL: 'https://app.example.test', [SWITCH]: 'true', INSTAGRAM_OWNER_LIMITS_ENABLED: '' };
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const a = randomUUID(), b = randomUUID(), userA = randomUUID(), userB = randomUUID(), agentA = randomUUID();
const seed = String(Date.now()).slice(-9);
const HOUR = 60 * 60_000;
let owner: pg.Client;
let igA = '', igA2 = '', igB = '', rule = '', flow = '';
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
const id = async (sql: string, values: unknown[]) => (await owner.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
const rows = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) => (await owner.query<T>(sql, values)).rows;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (code: number, subcode?: number) => json(400, { error: { message: 'x', code, ...(subcode ? { error_subcode: subcode } : {}) } });
const accepted = (url: string) => json(200, url.includes('/messages') ? { recipient_id: '1', message_id: `mid.${randomUUID()}` } : { id: next('179') });
/** Meta: `answer` decides (undefined: accepted). Returns the POSTs made. */
function meta(answer: (call: number) => Response | undefined = () => undefined) {
  const posts: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(String(url));
    return (init?.method === 'POST' ? answer(posts.length) : undefined) ?? accepted(String(url));
  }));
  return posts;
}
const comment = async (o: { ig?: string; account?: string; ageMs?: number } = {}) => id(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,rule_id,private_reply_status,received_at)
  VALUES($1,$2,$3,$4,$5,$6,'queued',$7)`, [o.account ?? a, o.ig ?? igA, next('18'), next('17'), next('7'), o.account === b ? null : rule, new Date(Date.now() - (o.ageMs ?? 0))]);
const event = async (eventId: string) => (await rows<{ status: string; wait: Date | null; reply: string | null }>(
  'SELECT private_reply_status AS status, private_reply_wait_until AS wait, public_reply_id AS reply FROM instagram_comment_events WHERE id=$1', [eventId]))[0];
const pause = async (ig = igA) => (await rows<{ until: Date | null; reason: string | null }>('SELECT sends_paused_until AS until, sends_paused_reason AS reason FROM instagram_accounts WHERE id=$1', [ig]))[0];
const jobs = (eventId: string) => rows<{ payload: Record<string, unknown>; run_at: Date }>("SELECT payload, run_at FROM jobs WHERE tenant_id=$1 AND payload->>'eventId'=$2 ORDER BY run_at", [a, eventId]);
const notes = (account = a) => rows<{ title: string; user_id: string }>("SELECT title, user_id FROM notifications WHERE account_id=$1 AND type='instagram_account_health'", [account]);
const turn = (ig: string, now: Date, reserved = false, account = a) => withTenant({ accountId: account, role: 'owner' }, (tx) => takeSendTurn(tx, account, ig, now, reserved), getWorkerPrisma());
const limit = (code: number) => new MetaApiError('x', { code, httpStatus: 400 });
async function chat(hoursAgo = 0) {
  const contact = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha')", [a, userA]);
  await owner.query("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [a, contact, igA, next('7')]);
  const conversation = await id("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)", [a, userA, contact, igA]);
  await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,$4)",
    [a, conversation, `in.${randomUUID()}`, new Date(Date.now() - hoursAgo * HOUR)]);
  return { contact, conversation };
}
const scoped = <T>(work: () => Promise<T>) => withJobScope({ accountId: a, role: 'owner' }, work);
/** A published Instagram flow. */
async function liveFlow(name: string, nodes: unknown[]) {
  const made = await id(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,$3,'draft','manual','{}','start','instagram')`, [a, userA, name]);
  await owner.query(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    SELECT account_id,id,1,trigger_type,trigger_config,'start','{}'::jsonb,channel_scope,$2::jsonb,user_id FROM flows WHERE id=$1 RETURNING id)
    UPDATE flows SET status='active',published_version_id=(SELECT id FROM v) WHERE id=$1`, [made, JSON.stringify(nodes)]);
  return made;
}
const start = async (who: { contact: string; conversation: string }, flowId = flow) => {
  await scoped(() => startFlowById({ accountId: a, flowId, userId: userA, contactId: who.contact, conversationId: who.conversation, message: { kind: 'text', text: '', meta_message_id: `test:${randomUUID()}` }, entryLimit: false }));
  return run(who.conversation);
};
const run = async (conversation: string) => (await rows<{ id: string; status: string; end_reason: string | null; transition_seq: number; delay_until: Date | null }>(
  'SELECT id, status, end_reason, transition_seq, delay_until FROM flow_runs WHERE conversation_id=$1', [conversation]))[0];
const fire = (r: { id: string; transition_seq: number }) => scoped(() => handleFlowTimer({ accountId: a, runId: r.id, nodeKey: 'm', seq: r.transition_seq, kind: 'delay' }));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram send limits on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Send limit test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB, agentA]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Send limits A',$2),($3,'Send limits B',$4)", [a, userA, b, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [a, userA, agentA, b, userB]);
    const add = (account: string, user: string) => id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5)`, [account, next('86'), encrypt('test-only-ig-token'), SCOPES, user]);
    igA = await add(a, userA); igA2 = await add(a, userA); igB = await add(b, userB);
    rule = await id("INSERT INTO instagram_comment_rules(account_id,instagram_account_id,keywords,reply_text,created_by_user_id) VALUES($1,$2,ARRAY['price'],'Here you go',$3)", [a, igA, userA]);
    flow = await liveFlow('Limits', [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'm' } },
      { node_key: 'm', node_type: 'send_message', config: { text: 'Welcome', next_node_key: 'end' } },
      { node_key: 'end', node_type: 'end', config: {} }]);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=NULL, sends_paused_reason=NULL, send_next_at=NULL, public_reply_refused_at=NULL WHERE account_id=ANY($1::uuid[])', [[a, b]]);
    await owner.query('DELETE FROM notifications WHERE account_id=ANY($1::uuid[])', [[a, b]]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      for (const table of ['jobs']) await owner.query(`DELETE FROM ${table} WHERE tenant_id=ANY($1::uuid[])`, [[a, b]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[a, b]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[a, b]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB, agentA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('gives every send of a burst its own place, also to several workers at once, and other accounts none of them', async () => {
    const now = new Date();
    const turns = await Promise.all(Array.from({ length: SEND_BURST + 6 }, () => turn(igA, now)));
    const waits = turns.filter((t): t is Date => t !== null).map((t) => t.getTime() - now.getTime()).sort((x, y) => x - y);
    expect(waits).toEqual([1, 2, 3, 4, 5, 6].map((i) => i * SEND_GAP_MS));
    // Whoever waited comes back for its place and takes no second one.
    expect(await turn(igA, new Date(now.getTime() + waits[0]), true)).toBeNull();
    expect(await turn(igA2, now)).toBeNull();
    expect(await turn(igB, now, false, b)).toBeNull();
    expect(await turn(igB, now)).toBeNull();
  });

  it('pauses only the limited account, tells the admins once, and waits longer when it is limited again or blocked', async () => {
    const now = new Date();
    await Promise.all([noteAccountLimit(a, igA, limit(80002), now), noteAccountLimit(a, igA, limit(4), now)]);
    expect(await pause()).toEqual({ until: new Date(now.getTime() + RATE_PAUSE_MS), reason: 'rate' });
    expect((await notes()).map((x) => x.user_id)).toEqual([userA]);
    expect(await turn(igA, now)).toEqual(new Date(now.getTime() + RATE_PAUSE_MS));
    expect(await turn(igA2, now)).toBeNull();
    expect(await turn(igB, now, false, b)).toBeNull();
    // Its place holds nothing back once the pause is over; limited again soon after it, the pause is longer and nobody is told twice.
    const after = new Date(now.getTime() + RATE_PAUSE_MS + 1);
    expect(await turn(igA, after, true)).toBeNull();
    await noteAccountLimit(a, igA, limit(4), after);
    expect((await pause()).until).toEqual(new Date(after.getTime() + REPEATED_RATE_PAUSE_MS));
    expect(await notes()).toHaveLength(1);
    await noteAccountLimit(a, igA, limit(368), after);
    expect(await pause()).toEqual({ until: new Date(after.getTime() + BLOCKED_PAUSE_MS), reason: 'blocked' });
    expect(await notes()).toHaveLength(2);
    // Another workspace cannot pause it, and a dead token or one person's refusal is no limit.
    await noteAccountLimit(b, igA2, limit(368), now);
    for (const code of [190, 551, 10]) await noteAccountLimit(a, igA2, limit(code), now);
    expect((await pause(igA2)).until).toBeNull();
  });

  it('comment DMs: a limit holds the DM, it goes later once, and the next ones do not ask Instagram meanwhile', async () => {
    const posts = meta((call) => (call === 1 ? refusal(80002) : undefined));
    const now = new Date(), [first, second] = [await comment(), await comment()];
    expect(await runPrivateReply(a, { eventId: first }, now)).toBe('throttled');
    expect(await runPrivateReply(a, { eventId: second }, now)).toBe('rate_limited');
    expect(posts).toHaveLength(1);
    for (const eventId of [first, second]) {
      const [job] = await jobs(eventId);
      expect(job.run_at.getTime()).toBeGreaterThanOrEqual(now.getTime() + RATE_PAUSE_MS);
      expect((await event(eventId)).status).toBe('queued');
      expect(await runPrivateReply(a, job.payload, job.run_at)).toBe('sent');
      expect(await runPrivateReply(a, job.payload, job.run_at)).toBe('noop');
    }
    expect(posts).toHaveLength(3);
  });

  it('a viral post: every comment is answered in its turn, none twice and none lost', async () => {
    const posts = meta();
    const now = new Date(Date.now() + 3 * HOUR), many = SEND_BURST + 8;
    const ids: string[] = [];
    for (let i = 0; i < many; i++) ids.push(await comment());
    const first = await Promise.all(ids.map((eventId) => runPrivateReply(a, { eventId }, now)));
    expect(first.filter((o) => o === 'sent')).toHaveLength(SEND_BURST);
    for (const [i, eventId] of ids.entries()) {
      if (first[i] === 'sent') continue;
      const [job] = await jobs(eventId);
      expect(await runPrivateReply(a, job.payload, job.run_at)).toBe('sent');
    }
    expect(posts).toHaveLength(many);
  });

  it('a comment DM that waited past its 7 days ends with a reason', async () => {
    meta((call) => (call === 1 ? refusal(368) : undefined));
    // A minute less than the pause: with exactly an hour left, the retry could fall on the last allowed millisecond.
    const eventId = await comment({ ageMs: 7 * 24 * HOUR - 59 * 60_000 });
    expect(await runPrivateReply(a, { eventId })).toBe('throttled');
    const [job] = await jobs(eventId);
    expect(await runPrivateReply(a, job.payload, job.run_at)).toBe('expired');
  });

  it('public replies wait in a job without spending an attempt, and are posted once', async () => {
    const posts = meta((call) => (call === 1 ? refusal(4) : undefined));
    const eventId = await comment();
    expect(await postCommentPublicReply(a, eventId, ['Sent you a DM'])).toBe('capped_wait');
    const [job] = await jobs(eventId);
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now() + RATE_PAUSE_MS - 60_000);
    await expect(handlePrivateReplyJob(a, job.payload)).rejects.toBeInstanceOf(JobHeldError);
    expect(posts).toHaveLength(1);
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=now() WHERE id=$1', [igA]);
    await handlePrivateReplyJob(a, job.payload);
    await handlePrivateReplyJob(a, job.payload);
    expect((await event(eventId)).reply).not.toBeNull();
    expect(posts).toHaveLength(2);
  });

  it('a refused public reply shows on the account and is told once a day', async () => {
    meta(() => refusal(10));
    expect(await postCommentPublicReply(a, await comment(), 'Hi')).toBe('rejected');
    expect(await postCommentPublicReply(a, await comment(), 'Hi')).toBe('rejected');
    expect(await notes()).toHaveLength(1);
    expect((await pause()).until).toBeNull();
    const views = await listInstagramAccounts({ accountId: a, userId: userA, role: 'owner' });
    expect(views.find((v) => v.id === igA)?.publicReplyRefusedAt).toBeTruthy();
    expect(views.find((v) => v.id === igA2)).not.toHaveProperty('publicReplyRefusedAt');
  });

  it('a flow waits at its step and sends once when the pause is over', async () => {
    const posts = meta((call) => (call === 1 ? refusal(613) : undefined));
    const who = await chat(), parked = await start(who);
    expect(parked).toMatchObject({ status: 'active', delay_until: expect.any(Date) });
    expect(parked.delay_until!.getTime()).toBeGreaterThan(Date.now() + RATE_PAUSE_MS - 60_000);
    // Another chat of the account: held before Instagram is asked.
    expect(await start(await chat())).toMatchObject({ status: 'active', delay_until: expect.any(Date) });
    expect(posts).toHaveLength(1);
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=now() WHERE id=$1', [igA]);
    expect(await fire(parked)).toBe('fired');
    expect(await run(who.conversation)).toMatchObject({ status: 'completed' });
    expect(posts).toHaveLength(2);
    expect(await fire(parked)).toBe('stale');
    expect(posts).toHaveLength(2);
  });

  const say = async (who: { conversation: string }, text: string) => {
    const mid = `in.${randomUUID()}`;
    const messageId = await id("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)", [a, who.conversation, text, mid]);
    return { mid, messageId };
  };
  const paused = (ms: number) => owner.query('UPDATE instagram_accounts SET sends_paused_until=$2 WHERE id=$1', [igA, new Date(Date.now() + ms)]);

  it('a burst of comments never holds up a chat', async () => {
    const posts = meta();
    const now = new Date();
    for (let i = 0; i < SEND_BURST + 20; i++) await turn(igA, now);
    expect(await start(await chat())).toMatchObject({ status: 'completed' });
    expect(posts).toHaveLength(1);
  });

  it('a flow that waits for the pause keeps the chat: the next message is its own, and nothing else answers or routes it', async () => {
    meta();
    await paused(HOUR);
    const who = await chat(), parked = await start(who);
    expect(parked).toMatchObject({ status: 'active', delay_until: expect.any(Date) });
    const { mid, messageId } = await say(who, 'price?');
    expect(await scoped(() => dispatchInboundToFlows({ accountId: a, userId: userA, contactId: who.contact, conversationId: who.conversation,
      message: { kind: 'text', text: 'price?', meta_message_id: mid }, isFirstInboundMessage: false }))).toMatchObject({ consumed: true, outcome: 'waiting' });
    expect(await scoped(() => applyInboundLifecycle({ accountId: a, conversationId: who.conversation, contactId: who.contact, messageId, text: 'price?' })))
      .toMatchObject({ botOwned: true });
    await paused(-1000);
    await fire(await run(who.conversation));
    expect(await run(who.conversation)).toMatchObject({ status: 'completed' });
  });

  it('a worker that stops between the refusal and the wait parks the step again, and it is sent once', async () => {
    const posts = meta((call) => (call === 1 ? refusal(4) : undefined));
    const who = await chat(), parked = await start(who);
    await owner.query('UPDATE flow_runs SET delay_until=NULL, transition_seq=0 WHERE id=$1', [parked.id]);
    await fire({ id: parked.id, transition_seq: -1 });
    expect(await run(who.conversation)).toMatchObject({ status: 'active', delay_until: expect.any(Date), transition_seq: 1 });
    expect(posts).toHaveLength(1);
    await owner.query('UPDATE flow_runs SET delay_until=NULL, transition_seq=0 WHERE id=$1', [parked.id]);
    await paused(-1000);
    await fire({ id: parked.id, transition_seq: -1 });
    expect(await run(who.conversation)).toMatchObject({ status: 'completed' });
    expect(posts).toHaveLength(2);
  });

  it.each([[408, 0], [400, 1], [400, 2]])('an unclear refusal (HTTP %i, code %i) of a public reply is never sent again', async (status, code) => {
    const posts = meta(() => json(status, { error: { message: 'x', code } }));
    const eventId = await comment();
    await postCommentPublicReply(a, eventId, 'Thanks');
    await postCommentPublicReply(a, eventId, 'Thanks');
    expect(posts).toHaveLength(1);
  });

  it('switched off while a refused public reply waits: it still goes out, once; not when a team member replied meanwhile', async () => {
    const posts = meta((call) => (call === 1 ? refusal(4) : undefined));
    const eventId = await comment(), answered = await comment();
    expect(await postCommentPublicReply(a, eventId, 'Thanks')).toBe('capped_wait');
    await paused(-1000);
    expect(await postCommentPublicReply(a, answered, 'Thanks')).toBe('capped_wait');
    vi.stubEnv(SWITCH, '');
    await owner.query(`INSERT INTO instagram_comment_actions(account_id,instagram_account_id,media_id,comment_id,action,status,reply_text,requested_by)
      SELECT account_id,instagram_account_id,media_id,comment_id,'reply','done','Hi',$2 FROM instagram_comment_events WHERE id=$1`, [answered, userA]);
    for (const e of [eventId, answered]) await handlePrivateReplyJob(a, (await jobs(e))[0].payload);
    expect(posts).toHaveLength(2);
    expect((await event(eventId)).reply).toBeTruthy();
    expect((await event(answered)).reply).toBeNull();
  });

  it('AI comment replies: a limited account waits, the other one is posted, one that waited for days ends with a reason', async () => {
    const posts = meta();
    await paused(HOUR);
    const add = async (ig: string, days = 0) => {
      const eventId = await comment({ ig });
      return id(`INSERT INTO instagram_ai_comment_queue(account_id,instagram_account_id,comment_event_id,comment_id,sentiment,intent,reply_text,created_at)
        SELECT account_id,instagram_account_id,id,comment_id,'positive','praise','Thanks',$2 FROM instagram_comment_events WHERE id=$1`, [eventId, new Date(Date.now() - days * 24 * HOUR)]);
    };
    const held = await add(igA), free = await add(igA2), old = await add(igA2, 5);
    await owner.query("UPDATE instagram_ai_comment_queue SET status='approved', decided_at=now() WHERE id=ANY($1::uuid[])", [[held, free, old]]);
    await runAiCommentJob(a);
    const state = async (row: string) => (await rows<{ s: string }>("SELECT status || ':' || COALESCE(error_code,'') AS s FROM instagram_ai_comment_queue WHERE id=$1", [row]))[0].s;
    expect([await state(held), await state(free), await state(old)]).toEqual(['approved:', 'sent:', 'failed:waited_too_long']);
    expect(posts).toHaveLength(1);
  });

  it('a step with a Failed path waits for a limit, and takes the path only for another refusal', async () => {
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'm' } }, { node_key: 'm', node_type: 'send_message', config: { text: 'Welcome', next_node_key: 'end', failure_next: 'other' } },
      { node_key: 'other', node_type: 'end', config: {} }, { node_key: 'end', node_type: 'end', config: {} }];
    const flowId = await liveFlow('Failed path', nodes);
    meta((call) => (call === 1 ? refusal(368) : call === 2 ? refusal(100) : undefined));
    const who = await chat(), parked = await start(who, flowId);
    expect(parked).toMatchObject({ status: 'active', delay_until: expect.any(Date) });
    expect((await pause()).reason).toBe('blocked');
    await paused(-1000);
    await fire(parked);
    const taken = await rows("SELECT 1 FROM flow_run_events WHERE flow_run_id=$1 AND payload->>'reason'='send_failed_path_taken'", [parked.id]);
    expect(taken).toHaveLength(1);
  });

  it('an empty message is not sent: the flow and the rule say so in their history, and the admins are told once a day', async () => {
    const posts = meta();
    const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'm' } }, { node_key: 'm', node_type: 'send_message', config: { text: '{{vars.nothing}}', next_node_key: 'end' } }, { node_key: 'end', node_type: 'end', config: {} }];
    const blank = await liveFlow('Blank', nodes);
    for (let i = 0; i < 2; i++) {
      const who = await chat();
      expect(await start(who, blank)).toMatchObject({ status: 'failed', end_reason: 'blank_message' });
    }
    const automation = await id(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Blank rule','keyword_match','{"keywords":["empty"],"match_type":"contains"}',true,'instagram')`, [a, userA]);
    await owner.query("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message','{\"text\":\"{{vars.nothing}}\"}',0)", [a, automation]);
    const who = await chat();
    await scoped(() => runAutomationsForTrigger({ accountId: a, triggerType: 'keyword_match', contactId: who.contact, channel: 'instagram', context: { message_text: 'empty', conversation_id: who.conversation } }));
    const alerts = await rows<{ title: string; body: string }>("SELECT title, body FROM notifications WHERE account_id=$1 AND type='flow_failed' ORDER BY created_at", [a]);
    expect(alerts.map((x) => x.title)).toEqual(['Blank: an empty message was not sent', 'Blank rule: an empty message was not sent']);
    expect(alerts[0].body).toContain('“Send message”');
    // Only the holding message of the failed runs, never an empty one.
    expect(await rows("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [who.conversation])).toEqual([]);
    expect(posts.length).toBeLessThanOrEqual(2);
  });

  it('a campaign stops for the pause, keeps the people left and sends each of them once', async () => {
    const posts = meta((call) => (call === 2 ? refusal(80002) : undefined));
    const campaign = await id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,channel,message_text,status) VALUES($1,$2,'Sale','','instagram','Hello','sending')`, [a, userA]);
    for (let i = 0; i < 3; i++) {
      const who = await chat();
      await owner.query("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,conversation_id,status) VALUES($1,$2,$3,$4,'pending')", [a, campaign, who.contact, who.conversation]);
    }
    const pass = () => deliverInstagramBroadcast(a, campaign, 'pending', { assertLease: () => {}, paceMs: 0 });
    expect(await pass()).toMatchObject({ sent: 1, failed: 0, remaining: 2, heldUntil: expect.any(Date) });
    expect(await pass()).toMatchObject({ sent: 0, failed: 0, remaining: 2, heldUntil: (await pause()).until });
    expect(posts).toHaveLength(2);
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=now() WHERE id=$1', [igA]);
    expect(await pass()).toMatchObject({ sent: 2, failed: 0, remaining: 0 });
    expect(posts).toHaveLength(4);
  });

  it('a rule waits at its step and sends once when the pause is over', async () => {
    const posts = meta((call) => (call === 1 ? refusal(4) : undefined));
    const automation = await id(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Welcome','keyword_match','{"keywords":["hi"],"match_type":"contains"}',true,'instagram')`, [a, userA]);
    await owner.query("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message','{\"text\":\"Hello\"}',0)", [a, automation]);
    const who = await chat();
    await scoped(() => runAutomationsForTrigger({ accountId: a, triggerType: 'keyword_match', contactId: who.contact, channel: 'instagram',
      context: { message_text: 'hi', conversation_id: who.conversation } }));
    const waiting = () => rows<Parameters<typeof resumePendingExecution>[0] & { run_at: Date }>('SELECT * FROM automation_pending_executions WHERE automation_id=$1 ORDER BY created_at DESC LIMIT 1', [automation]);
    const [parked] = await waiting();
    expect(parked.run_at.getTime()).toBeGreaterThan(Date.now() + RATE_PAUSE_MS - 60_000);
    // Still paused: it waits again without asking Instagram; then it goes, once.
    await scoped(() => resumePendingExecution(parked));
    expect(posts).toHaveLength(1);
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=now() WHERE id=$1', [igA]);
    await scoped(async () => resumePendingExecution((await waiting())[0]));
    expect(posts).toHaveLength(2);
    expect(await rows("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [who.conversation])).toEqual([{ content_text: 'Hello' }]);
  });

  it('a flow that waited past the 24 hours ends with the reason and sends nothing', async () => {
    const posts = meta();
    await noteAccountLimit(a, igA, limit(4));
    const who = await chat(23), parked = await start(who);
    await owner.query("UPDATE messages SET created_at=created_at - interval '2 hours' WHERE conversation_id=$1", [who.conversation]);
    await owner.query('UPDATE instagram_accounts SET sends_paused_until=now() WHERE id=$1', [igA]);
    await fire(parked);
    expect(await run(who.conversation)).toMatchObject({ status: 'cancelled', end_reason: 'window_closed' });
    expect(posts).toHaveLength(0);
  });

  it("a person's own reply goes during a pause; an automated one is refused before Instagram, and its intent is not unclear", async () => {
    const posts = meta();
    await noteAccountLimit(a, igA, limit(4));
    const { conversation } = await chat();
    const target = await withTenant({ accountId: a, role: 'owner' }, (tx) => loadInstagramTarget(tx, a, conversation), getWorkerPrisma());
    const key = `test:${randomUUID()}`;
    await expect(dispatchOnce(a, key, () => sendInstagramText(target, 'Hi', { sender: 'automated', now: new Date(), pausable: true }))).rejects.toBeInstanceOf(SendsPausedError);
    expect(await rows('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${a}:${key}`])).toEqual([{ status: 'failed' }]);
    expect(posts).toHaveLength(0);
    await sendInstagramText(target, 'Hi', { sender: 'staff', now: new Date() });
    // A payment or shop link a person sends counts as automated for the window only.
    await sendInstagramText(target, 'Your link', { sender: 'automated', now: new Date() });
    expect(posts).toHaveLength(2);
  });

  it('switch off: nothing is stored, spaced or held, and a limited DM is tried again after 10 minutes as before', async () => {
    vi.stubEnv(SWITCH, '');
    meta((call) => (call === 1 ? refusal(4) : undefined));
    const now = new Date(), eventId = await comment();
    expect(await runPrivateReply(a, { eventId }, now)).toBe('throttled');
    expect(await jobs(eventId)).toMatchObject([{ run_at: new Date(now.getTime() + 10 * 60_000) }]);
    expect(await start(await chat())).toMatchObject({ status: 'completed' });
    expect(await pause()).toEqual({ until: null, reason: null });
    expect(await rows('SELECT 1 FROM instagram_accounts WHERE id=$1 AND send_next_at IS NOT NULL', [igA])).toEqual([]);
    expect(await notes()).toEqual([]);
  });
});
