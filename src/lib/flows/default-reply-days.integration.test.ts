// v3.3-b on PostgreSQL: a default reply answers a person once every N days (the run row is the record), also when two messages
// arrive at once in two chats, and stays quiet for story replies when asked to. Meta is the stubbed fetch.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { dispatchInboundToFlows } from './engine';
import { ALL_CAPABILITIES } from './node-registry';
import type { FlowEntryLimit, ParsedInbound } from './types';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const SWITCH = 'IG_DEFAULT_REPLY_V2_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  APP_URL: 'https://app.example.test', FLOW_ENTRY_LIMIT_ENABLED: 'true', [SWITCH]: 'true',
};
const A = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const DAY = 24;
const sent: string[] = [];
let owner: pg.Client;
let counter = 0;
let shop = '', studio = '', numbers: string[] = [];
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const inA = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);

type Channel = 'whatsapp' | 'instagram';
/** A live default reply (or another trigger) that says its own name and ends. */
async function live(name: string, cfg: Record<string, unknown>, channel: Channel = 'whatsapp', limit?: FlowEntryLimit, trigger = 'default_reply') {
  const id = randomUUID();
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope,fallback_policy)
    VALUES($1,$2,$3,$4,'draft',$8,$5,'start',$6,$7)`, [id, A, user, name, JSON.stringify({ frequency: 'once_per_24h', ...cfg }), channel,
    JSON.stringify(limit === undefined ? {} : { entry_limit: limit }), trigger]);
  for (const [key, type, config] of [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: name, next_node_key: '' }]])
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(config)]);
  await withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId: id, userId: user, caps: ALL_CAPABILITIES }));
  return id;
}
async function newContact() {
  const id = randomUUID();
  await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Asha',$4)", [id, A, user, `1419${seed}${++counter}`]);
  return id;
}
/** A chat on a WhatsApp number or an Instagram account. The customer just wrote, so the 24-hour window is open. */
async function chat(contact: string, channel: Channel, on: string) {
  const conversation = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,status,channel,instagram_account_id,whatsapp_config_id)
    VALUES($1,$2,$3,'open',$4,$5,$6) RETURNING id`, [A, user, contact, channel, channel === 'instagram' ? on : null, channel === 'whatsapp' ? on : null]))[0].id as string;
  if (channel === 'instagram') await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)",
    [A, contact, on, `7${seed}${++counter}`]);
  return { contact, conversation };
}
type Chat = Awaited<ReturnType<typeof chat>>;
/** The customer writes; `ig` is what the webhook stored about the Instagram message. */
async function say(c: Chat, ig?: Record<string, unknown>) {
  const mid = `in.${randomUUID()}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_payload) VALUES($1,$2,'customer','text','hello',$3,$4)",
    [A, c.conversation, mid, ig ? JSON.stringify({ ig }) : null]);
  return inA(() => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact, conversationId: c.conversation, isFirstInboundMessage: false,
    message: { kind: 'text', text: 'hello', meta_message_id: mid } as ParsedInbound }));
}
/** The flow's runs started `hours` ago. */
const age = (flowId: string, hours: number) => q('UPDATE flow_runs SET started_at=now()-make_interval(mins=>$2::int) WHERE flow_id=$1', [flowId, Math.round(hours * 60)]);
const runs = async (flowId: string) => Number((await q('SELECT count(*) AS n FROM flow_runs WHERE flow_id=$1', [flowId]))[0].n);
const heard = () => sent.splice(0);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Default reply every N days (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Days','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Days',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [A, user]);
    for (const tag of ['a', 'b']) numbers.push((await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'waba-days',$4,'connected',$5) RETURNING id`, [A, user, `pn-${tag}-${A.slice(0, 8)}`, encrypt('token-test'), tag === 'a']))[0].id);
    const account = async (n: number) => (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [A, `8${n}${seed}`, `shop${n}`, encrypt('test-only-ig-token'),
      ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], user]))[0].id as string;
    shop = await account(1);
    studio = await account(2);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [A]);
    sent.length = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: { body: string }; message?: { text?: string } };
      sent.push(body.text?.body ?? body.message?.text ?? '');
      return Response.json({ messages: [{ id: `wamid.days.${randomUUID()}` }], message_id: `mid.${randomUUID()}` });
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    numbers = [];
    await disconnectDatabases();
  });

  it.each([1, 7, 90])('every %i days: nothing before the time is over, one reply after it, and only for that person', async (days) => {
    const id = await live('hi', { every_days: days });
    const c = await chat(await newContact(), 'whatsapp', numbers[0]);
    await say(c);
    await say(c);
    expect(heard()).toEqual(['hi']);
    await age(id, days * DAY - 1);
    expect(await say(c)).toEqual({ consumed: false, outcome: 'no_match' });
    await say(await chat(await newContact(), 'whatsapp', numbers[0]));
    expect(heard()).toEqual(['hi']);
    await age(id, days * DAY + 1);
    await say(c);
    await say(c);
    expect(heard()).toEqual(['hi']);
  });

  it('two messages at once, in two chats of the same person, give one reply', async () => {
    const id = await live('hi', { every_days: 7 });
    for (let i = 0; i < 4; i += 1) {
      const contact = await newContact();
      const chats = await Promise.all(numbers.map((number) => chat(contact, 'whatsapp', number)));
      await Promise.all(chats.map((c) => say(c)));
      expect(heard()).toEqual(['hi']);
    }
    expect(await runs(id)).toBe(4);
  });

  it.each([['default_reply', 'whatsapp'], ['ig_story_mention', 'instagram']] as const)('plain once per 24 hours (%s): two messages at once in two chats give one reply, with every switch off', async (trigger, channel) => {
    vi.stubEnv(SWITCH, '');
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', '');
    const id = await live('hi', {}, channel, undefined, trigger);
    const mention = trigger === 'ig_story_mention' ? { story_mention: true } : undefined;
    for (let i = 0; i < 4; i += 1) {
      const contact = await newContact();
      const chats = await Promise.all((channel === 'instagram' ? [shop, studio] : numbers).map((on) => chat(contact, channel, on)));
      await Promise.all(chats.map((c) => say(c, mention)));
      expect(heard()).toEqual(['hi']);
    }
    expect(await runs(id)).toBe(4);
  });

  it('every time still answers two messages at once in two chats', async () => {
    await live('hi', { frequency: 'every_time' });
    const contact = await newContact();
    const chats = await Promise.all(numbers.map((number) => chat(contact, 'whatsapp', number)));
    await Promise.all(chats.map((c) => say(c)));
    expect(heard()).toEqual(['hi', 'hi']);
  });

  it('keeps to the entry limit too, whichever is longer', async () => {
    for (const [days, limit, blocked, open] of [[2, 5 * DAY, 3 * DAY, 6 * DAY], [5, 2 * DAY, 3 * DAY, 6 * DAY]] as const) {
      const id = await live('hi', { every_days: days }, 'whatsapp', limit);
      const c = await chat(await newContact(), 'whatsapp', numbers[0]);
      await say(c);
      await age(id, blocked);
      await say(c);
      expect(heard()).toEqual(['hi']);
      await age(id, open);
      await say(c);
      expect(heard()).toEqual(['hi']);
      await q("UPDATE flows SET status='archived' WHERE id=$1", [id]);
    }
  });

  it("another account's own default reply still answers the same person", async () => {
    await live('shop', { every_days: 30, instagram_account_id: shop }, 'instagram');
    await live('studio', { every_days: 30, instagram_account_id: studio }, 'instagram');
    const contact = await newContact();
    const inShop = await chat(contact, 'instagram', shop), inStudio = await chat(contact, 'instagram', studio);
    await say(inShop);
    await say(inStudio);
    await say(inShop);
    await say(inStudio);
    expect(heard()).toEqual(['shop', 'studio']);
  });

  it('switch off: a number of days is once per 24 hours', async () => {
    vi.stubEnv(SWITCH, '');
    const id = await live('hi', { every_days: 30 });
    const c = await chat(await newContact(), 'whatsapp', numbers[0]);
    await say(c);
    await age(id, 23);
    await say(c);
    expect(heard()).toEqual(['hi']);
    await age(id, 25);
    await say(c);
    expect(heard()).toEqual(['hi']);
    // Turned on again, the runs from before count.
    vi.stubEnv(SWITCH, 'true');
    await age(id, 25);
    await say(c);
    expect(heard()).toEqual([]);
  });

  it('leaves replies and reactions to a story unanswered, and answers everything else', async () => {
    const id = await live('hi', { frequency: 'every_time', skip_story_replies: true }, 'instagram');
    const c = await chat(await newContact(), 'instagram', shop);
    expect(await say(c, { story: true, story_id: '18011' })).toEqual({ consumed: false, outcome: 'no_match' });
    await say(c, { story: true, story_id: '18011', reaction: true });
    expect([heard(), await runs(id)]).toEqual([[], 0]);
    await say(c);
    await say(c, { shared_post: true, shared_media_id: '179' });
    expect(heard()).toEqual(['hi', 'hi']);
    vi.stubEnv(SWITCH, '');
    await say(c, { story: true, story_id: '18011' });
    expect(heard()).toEqual(['hi']);
  });
});
