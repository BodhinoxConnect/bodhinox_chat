// v3.3-b on PostgreSQL: "Ask to follow" remembers for 30 days that a person follows, and lets people pass after N tries. The link still
// goes through the ordinary send, which checks the 24-hour window. Instagram is the stubbed fetch.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { seenFollowingRecently } from '@/lib/instagram/profile';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { databaseAdmin } from './admin-client';
import { dispatchInboundToFlows } from './engine';
import { evaluateConditionStep, followTriesVar } from './engine/follow-gate';
import { ALL_CAPABILITIES } from './node-registry';
import type { FlowNodeRow, FlowRunRow, ParsedInbound } from './types';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'IG_FOLLOW_GATE_V2_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  APP_URL: 'https://app.example.test', [SWITCH]: 'true',
};
const A = randomUUID(), B = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let counter = 0;
let account = '';
/** What Instagram answers about the person (null: it refuses), how often it was asked, and what was sent. */
const meta = { follows: false as boolean | null, asked: 0, sent: [] as string[] };
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const inA = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);

const FOLLOWS = { subject: 'ig_profile', subject_key: 'follows_business', operator: 'equals', value: 'true' };
/** A keyword → "follows you?" → the link, or "Follow us" with a button back to the check. */
async function gate(options: Record<string, unknown>) {
  const id = randomUUID(), word = `gate${seed}n${++counter}x`;
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,$3,'Gate','draft','keyword',$4,'start','instagram')`,
    [id, A, user, JSON.stringify({ keywords: [word] })]);
  for (const [key, type, cfg] of [
    ['start', 'start', { next_node_key: 'check' }],
    ['check', 'condition', { ...FOLLOWS, true_next: 'link', false_next: 'ask', ...options }],
    ['ask', 'send_buttons', { text: 'Follow us', buttons: [{ reply_id: 'followed', title: 'I followed', next_node_key: 'check' }] }],
    ['link', 'send_message', { text: 'The link', next_node_key: '' }],
  ]) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(cfg)]);
  await withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId: id, userId: user, caps: ALL_CAPABILITIES }));
  return { id, word };
}
async function person() {
  const contact = randomUUID();
  await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Asha','')", [contact, A, user]);
  await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [A, contact, account, `7${seed}${++counter}`]);
  const conversation = (await q("INSERT INTO conversations(account_id,user_id,contact_id,status,channel,instagram_account_id) VALUES($1,$2,$3,'open','instagram',$4) RETURNING id",
    [A, user, contact, account]))[0].id as string;
  return { contact, conversation };
}
type Person = Awaited<ReturnType<typeof person>>;
async function write(p: Person, message: { kind: string; text?: string; reply_id?: string; reply_title?: string }) {
  const mid = `in.${randomUUID()}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)", [A, p.conversation, message.text ?? 'tap', mid]);
  return inA(() => dispatchInboundToFlows({ accountId: A, userId: user, contactId: p.contact, conversationId: p.conversation, isFirstInboundMessage: false,
    message: { ...message, meta_message_id: mid } as ParsedInbound }));
}
const say = (p: Person, text: string) => write(p, { kind: 'text', text });
const tap = (p: Person) => write(p, { kind: 'interactive_reply', reply_id: 'followed', reply_title: 'I followed' });
const seenDaysAgo = (p: Person, days: number | null) => q('UPDATE contact_channel_identities SET last_seen_following_at=now()-make_interval(days=>$2::int) WHERE contact_id=$1', [p.contact, days]);
const lastSeen = async (p: Person) => (await q('SELECT last_seen_following_at AS at FROM contact_channel_identities WHERE contact_id=$1', [p.contact]))[0].at as Date | null;
/** What was sent and how often Instagram was asked since the last look. */
const look = () => { const seen = [meta.sent.splice(0), meta.asked]; meta.asked = 0; return seen; };
const reasons = async (flowId: string) => (await q(`SELECT e.payload->>'reason' AS reason FROM flow_run_events e JOIN flow_runs r ON r.id=e.flow_run_id
  WHERE r.flow_id=$1 AND e.node_key='check' AND e.payload ? 'condition_result' ORDER BY e.created_at`, [flowId])).map((r) => r.reason);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Follow gate memory and tries (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Gate','test-only-hash')", [user, `${user}@example.invalid`]);
    for (const id of [A, B]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Gate',$2)", [id, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [id, user]);
    }
    account = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`,
      [A, `87${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], user]))[0].id;
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    Object.assign(meta, { follows: false, asked: 0, sent: [] });
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/messages')) {
        const { message } = JSON.parse(String(init?.body)) as { message: { text?: string; attachment?: { payload: { text?: string } } } };
        meta.sent.push(message.text ?? message.attachment?.payload.text ?? '');
        return Response.json({ message_id: `mid.${randomUUID()}` });
      }
      meta.asked += 1;
      return meta.follows === null ? Response.json({ error: { message: 'no consent', code: 230 } }, { status: 400 }) : Response.json({ id: '1', is_user_follow_business: meta.follows });
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('remembers a follower for 30 days without asking Instagram, then asks again', async () => {
    const { id, word } = await gate({ follow_remember: true });
    const p = await person();
    meta.follows = true;
    await say(p, word);
    expect(look()).toEqual([['The link'], 1]);
    expect(Date.now() - (await lastSeen(p))!.getTime()).toBeLessThan(60_000);
    meta.follows = false;
    await seenDaysAgo(p, 29);
    await say(p, word);
    expect(look()).toEqual([['The link'], 0]);
    expect(await reasons(id)).toEqual([null, 'follow_remembered']);
    await seenDaysAgo(p, 31);
    await say(p, word);
    expect(look()).toEqual([['Follow us'], 1]);
  });

  it('only a live "follows" is remembered, and a gate without the option always asks', async () => {
    const { word } = await gate({ follow_remember: true });
    const p = await person();
    await q('UPDATE contact_channel_identities SET follows_business=true WHERE contact_id=$1', [p.contact]);
    meta.follows = null;
    await say(p, word);
    // Instagram did not answer: the stored fact opens the gate, as before, but is not remembered.
    expect([look(), await lastSeen(p)]).toEqual([[['The link'], 1], null]);
    const plain = await gate({});
    await seenDaysAgo(p, 1);
    meta.follows = false;
    await say(p, plain.word);
    expect(look()).toEqual([['Follow us'], 1]);
  });

  it('is private to the workspace and the person', async () => {
    const p = await person(), other = await person();
    await seenDaysAgo(p, 1);
    expect([await seenFollowingRecently(A, p.conversation), await seenFollowingRecently(A, other.conversation), await seenFollowingRecently(B, p.conversation)]).toEqual([true, false, false]);
  });

  it.each([1, 2, 5])('sends the link anyway at try %i, the first arrival not counted, and says so in the history', async (tries) => {
    const { id, word } = await gate({ follow_max_tries: tries });
    const p = await person();
    await say(p, word);
    for (let i = 1; i < tries; i += 1) await tap(p);
    expect(look()).toEqual([Array(tries).fill('Follow us'), tries]);
    await tap(p);
    expect(look()).toEqual([['The link'], 1]);
    expect((await reasons(id)).filter(Boolean)).toEqual(['follow_gate_sent_anyway']);
    expect((await q('SELECT status FROM flow_runs WHERE flow_id=$1', [id]))[0].status).toBe('completed');
    // Passing this way is not following.
    expect(await lastSeen(p)).toBeNull();
  });

  it('a follower passes at once, two people are counted apart, and a new run starts from zero', async () => {
    const { word } = await gate({ follow_max_tries: 2 });
    const [p, other] = [await person(), await person()];
    await say(p, word);
    await tap(p);
    await say(other, word);
    await tap(other);
    expect(look()[0]).toEqual(Array(4).fill('Follow us'));
    await tap(p);
    expect(look()[0]).toEqual(['The link']);
    meta.follows = true;
    await tap(other);
    expect(look()[0]).toEqual(['The link']);
    meta.follows = false;
    await say(p, word);
    await tap(p);
    expect(look()[0]).toEqual(['Follow us', 'Follow us']);
  });

  it('a repeated job counts the same arrival once, and a run started by Connect flow starts from zero', async () => {
    const { id, word } = await gate({ follow_max_tries: 1 });
    const p = await person();
    await say(p, word);
    const [row] = await q('SELECT * FROM flow_runs WHERE flow_id=$1', [id]) as FlowRunRow[];
    const node = { node_key: 'check', node_type: 'condition', config: { ...FOLLOWS, follow_max_tries: 1 } } as unknown as FlowNodeRow;
    // The database client gives a fresh run each time, so Instagram is asked again.
    const arrive = (over: Partial<FlowRunRow> = {}) => inA(() => evaluateConditionStep(databaseAdmin(), { ...row, ...over }, node));
    const first = `${row.id}:${row.transition_seq}:0`;
    expect(await arrive({ vars: { [followTriesVar('check')]: first } })).toEqual({ holds: false });
    expect(await arrive({ vars: { [followTriesVar('check')]: first.replace(row.id, randomUUID()) } })).toEqual({ holds: false });
    expect(await arrive({ vars: { [followTriesVar('check')]: `${row.id}:${(row.transition_seq ?? 0) - 1}:0` } })).toEqual({ holds: true, reason: 'follow_gate_sent_anyway' });
  });

  it('"send anyway" sends nothing once the 24-hour window is closed', async () => {
    const { id, word } = await gate({ follow_max_tries: 1 });
    const p = await person();
    await say(p, word);
    look();
    const mid = `in.${randomUUID()}`;
    await q("UPDATE messages SET created_at=now()-interval '49 hours' WHERE conversation_id=$1", [p.conversation]);
    await inA(() => dispatchInboundToFlows({ accountId: A, userId: user, contactId: p.contact, conversationId: p.conversation, isFirstInboundMessage: false,
      message: { kind: 'interactive_reply', reply_id: 'followed', reply_title: 'I followed', meta_message_id: mid } }));
    expect(look()[0]).toEqual([]);
    expect((await q('SELECT status,end_reason FROM flow_runs WHERE flow_id=$1', [id]))[0]).toEqual({ status: 'cancelled', end_reason: 'window_closed' });
  });

  it('switch off: Instagram is asked every time and nobody passes without following', async () => {
    vi.stubEnv(SWITCH, '');
    const { word } = await gate({ follow_remember: true, follow_max_tries: 1 });
    const p = await person();
    await seenDaysAgo(p, 1);
    await say(p, word);
    for (let i = 0; i < 3; i += 1) await tap(p);
    expect(look()).toEqual([Array(4).fill('Follow us'), 4]);
    meta.follows = true;
    await tap(p);
    expect(look()).toEqual([['The link'], 1]);
  });
});
