import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// A05 on PostgreSQL: the waiting time before the same person enters a flow again (121). Meta's HTTP call and webhook
// delivery are the only fakes.
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { handleApiStartFlowJob } from '@/lib/api/v1/start-flow';
import type { DomainEventRow } from '@/lib/events/store';
import { runCommentFlowJob } from '@/lib/instagram/private-reply';
import { handleFlowContactEvent, handleFlowDateStart } from './contact-event-start';
import { dispatchInboundToFlows, startEventRun, startFlowById, startTagAddedFlows } from './engine';
import { startFlowsForEvent } from './event-start';
import { ALL_CAPABILITIES } from './node-registry';
import { handleFlowScheduleStart } from './schedule-start';
import type { FlowEntryLimit, ParsedInbound } from './types';
import { publishFlow, readPublishState } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
  FLOW_ENTRY_LIMIT_ENABLED: 'true', AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true',
};
const A = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const DAY = 24;
/** Every message and public reply that left, as "text" or "public:text". */
const sent: string[] = [];
let owner: pg.Client;
let counter = 0;
let igAccount = '', secondNumber = '';
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const inA = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);

type Node = [key: string, type: string, config: Record<string, unknown>];
type Trigger = { type: string; config?: Record<string, unknown> };
/** A flow that says its own name and ends, so its run is over before the next start. */
async function flow(name: string, trigger: Trigger, limit?: FlowEntryLimit, o: { channel?: string; nodes?: Node[]; testNumbers?: string[] } = {}) {
  const id = randomUUID();
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope,fallback_policy,test_numbers)
    VALUES($1,$2,$3,$4,'draft',$5,$6,'start',$7,$8,$9)`, [id, A, user, name, trigger.type, JSON.stringify(trigger.config ?? {}), o.channel ?? 'whatsapp',
    JSON.stringify(limit === undefined ? {} : { entry_limit: limit }), o.testNumbers ?? []]);
  for (const [key, type, cfg] of o.nodes ?? [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: name, next_node_key: '' }]] as Node[])
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(cfg)]);
  return id;
}
const publish = (flowId: string) => withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) =>
  publishFlow(tx, { accountId: A, flowId, userId: user, caps: ALL_CAPABILITIES }));
/** Live without the publish check, which asks for a template before a business-initiated text: the 24-hour window is open here. */
const forceLive = async (...args: Parameters<typeof flow>) => {
  const id = await flow(...args);
  await q(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    SELECT account_id,id,1,trigger_type,trigger_config,'start',fallback_policy,channel_scope,
      (SELECT jsonb_agg(jsonb_build_object('node_key',node_key,'node_type',node_type,'config',config)) FROM flow_nodes WHERE flow_id=flows.id),user_id
    FROM flows WHERE id=$1 RETURNING id) UPDATE flows SET status='active',published_version_id=(SELECT id FROM v) WHERE id=$1`, [id]);
  return id;
};
const live = async (...args: Parameters<typeof flow>) => { const id = await flow(...args); await publish(id); return id; };
const keyword = () => { const word = `limit${seed}n${++counter}x`; return { word, trigger: { type: 'keyword', config: { keywords: [word] } } }; };

async function chat(contact: string, channel: 'whatsapp' | 'instagram' = 'whatsapp', number: string | null = null) {
  const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,status,channel,instagram_account_id,whatsapp_config_id)
    VALUES($1,$2,$3,'open',$4,$5,$6) RETURNING id`, [A, user, contact, channel, channel === 'instagram' ? igAccount : null, number]))[0].id as string;
  // The customer just wrote, so the 24-hour window is open.
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)",
    [A, id, `in.${randomUUID()}`]);
  return id;
}
async function customer() {
  const contact = randomUUID(), phone = `1418${seed}${++counter}`;
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, A, user, 'Asha', phone]);
  return { contact, phone, conversation: await chat(contact) };
}
type Customer = { contact: string; conversation: string };
const write = (c: Customer, message: Partial<ParsedInbound> & { kind: string }) => inA(() => dispatchInboundToFlows({ accountId: A, userId: user,
  contactId: c.contact, conversationId: c.conversation, isFirstInboundMessage: false,
  message: { meta_message_id: `wamid.in.${randomUUID()}`, ...message } as ParsedInbound }));
const say = (c: Customer, text: string) => write(c, { kind: 'text', text });
const explicit = (c: Customer, flowId: string, entryLimit: boolean) => inA(() => startFlowById({ accountId: A, userId: user, contactId: c.contact,
  conversationId: c.conversation, flowId, entryLimit, message: { kind: 'text', text: '', meta_message_id: `x.${randomUUID()}` } }));
const runs = async (flowId: string, contact?: string) => Number((await q(
  'SELECT count(*) AS n FROM flow_runs WHERE flow_id=$1 AND ($2::uuid IS NULL OR contact_id=$2)', [flowId, contact ?? null]))[0].n);
/** Moves the flow's runs into the past, as if they had started `hours` ago. */
const age = (flowId: string, hours: number) => q("UPDATE flow_runs SET started_at=now()-make_interval(mins=>$2::int) WHERE flow_id=$1", [flowId, Math.round(hours * 60)]);
/** What was sent since the last look. */
const heard = () => sent.splice(0);
/** A test's flows stop listening, so the next test's messages meet only its own. */
const quiet = () => q("UPDATE flows SET status='archived' WHERE account_id=$1", [A]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Entry limit (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Limit','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Limit',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [A, user]);
    const number = async (tag: string, main: boolean) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'waba-limit',$4,'connected',$5) RETURNING id`, [A, user, `pn-${tag}-${A.slice(0, 8)}`, encrypt('token-test'), main]))[0].id;
    await number('a', true);
    secondNumber = await number('b', false);
    igAccount = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [A, `86${seed}`, encrypt('test-only-ig-token'),
      ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], user]))[0].id;
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    await quiet();
    sent.length = 0;
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: { body: string }; message?: string | { text?: string } };
      if (String(url).includes('/replies')) { sent.push(`public:${String(body.message)}`); return Response.json({ id: `179${seed}${++counter}` }); }
      sent.push(body.text?.body ?? (body.message as { text?: string } | undefined)?.text ?? '');
      return Response.json({ messages: [{ id: `wamid.limit.${randomUUID()}` }], message_id: `mid.${randomUUID()}` });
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
    await disconnectDatabases();
  });

  it.each<[string, FlowEntryLimit, number, number | null]>([
    ['1 hour', 1, 0.95, 1.05], ['365 days', 365 * DAY, 364 * DAY, 366 * DAY], ['once ever', 'once_ever', 2000 * DAY, null],
  ])('%s: keeps the same person out until the time since the last run is over, and nobody else', async (_name, limit, tooSoon, late) => {
    const { word, trigger } = keyword();
    const id = await live(word, trigger, limit);
    const c = await customer();
    await say(c, word);
    expect(heard()).toEqual([word]);
    expect(await say(c, word)).toEqual({ consumed: false, outcome: 'no_match' });
    await age(id, tooSoon);
    await say(c, word);
    expect([heard(), await runs(id)]).toEqual([[], 1]);
    await say(await customer(), word);
    expect(heard()).toEqual([word]);
    if (late === null) return;
    await age(id, late);
    await say(c, word);
    // The time now counts from the new run, not from the first one.
    await say(c, word);
    expect([heard(), await runs(id, c.contact)]).toEqual([[word], 2]);
  });

  it('switch off: the limit is ignored', async () => {
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', '');
    const { word, trigger } = keyword();
    const id = await live(word, trigger, 'once_ever');
    const c = await customer();
    for (let i = 0; i < 3; i += 1) await say(c, word);
    expect([heard().length, await runs(id)]).toEqual([3, 3]);
    // Turned on, the runs from before count.
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true');
    await say(c, word);
    expect(heard()).toEqual([]);
  });

  it('a held-back flow counts as not matching: the next flow answers, then the default reply, then nobody', async () => {
    const { word, trigger } = keyword();
    await live('first', trigger, 24);
    const second = await live('second', trigger, 24);
    const fallback = await live('default', { type: 'default_reply', config: { frequency: 'every_time' } }, 24);
    const c = await customer();
    for (let i = 0; i < 3; i += 1) await say(c, word);
    expect(heard()).toEqual(['first', 'second', 'default']);
    expect((await say(c, word)).consumed).toBe(false);
    expect([await runs(second), await runs(fallback), heard()]).toEqual([1, 1, []]);
  });

  it('with "once in 24 hours" both settings must allow the start', async () => {
    const shorter = await live('shorter', { type: 'default_reply', config: { frequency: 'once_per_24h' } }, 1);
    const c = await customer();
    await say(c, 'hello');
    await age(shorter, 2);
    await say(c, 'hello');
    expect(heard()).toEqual(['shorter']);
    await age(shorter, 25);
    await say(c, 'hello');
    expect(heard()).toEqual(['shorter']);
    await quiet();
    const longer = await live('longer', { type: 'default_reply', config: { frequency: 'once_per_24h' } }, 48);
    await say(c, 'hello');
    await age(longer, 25);
    await say(c, 'hello');
    expect(heard()).toEqual(['longer']);
    await age(longer, 49);
    await say(c, 'hello');
    expect(heard()).toEqual(['longer']);
  });

  it('test runs of a draft are never limited and do not count once the flow is live', async () => {
    const { word, trigger } = keyword();
    const c = await customer();
    const id = await flow(word, trigger, 'once_ever', { testNumbers: [c.phone] });
    await say(c, word);
    await say(c, word);
    expect([heard().length, await runs(id)]).toEqual([2, 2]);
    await publish(id);
    await say(c, word);
    await say(c, word);
    expect([heard().length, await runs(id)]).toEqual([1, 3]);
  });

  it('the published version decides; restoring an older one brings its limit back', async () => {
    const { word, trigger } = keyword();
    const id = await live(word, trigger, 'once_ever');
    const c = await customer();
    await say(c, word);
    const state = () => withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) => readPublishState(tx, A, id));
    expect((await state())?.has_unpublished_changes).toBe(false);
    await q("UPDATE flows SET fallback_policy='{}' WHERE id=$1", [id]);
    expect((await state())?.has_unpublished_changes).toBe(true);
    await say(c, word);
    expect(heard()).toEqual([word]);
    await publish(id);
    await say(c, word);
    expect(heard()).toEqual([word]);
    await q("UPDATE flows SET fallback_policy=(SELECT fallback_policy FROM flow_versions WHERE flow_id=$1 AND version=1) WHERE id=$1", [id]);
    await publish(id);
    await say(c, word);
    expect(heard()).toEqual([]);
  });

  it('a clear choice is not limited: an explicit start without the limit, a connected flow, a conversation starter', async () => {
    const { word, trigger } = keyword();
    const target = await live('target', { type: 'manual' }, 'once_ever');
    await live('connect', trigger, undefined, { nodes: [['start', 'start', { next_node_key: 'go' }], ['go', 'connect_flow', { flow_id: target }]] });
    const c = await customer();
    expect(await explicit(c, target, true)).toEqual({ outcome: 'started' });
    expect(await explicit(c, target, true)).toEqual({ outcome: 'held' });
    expect(await explicit(c, target, false)).toEqual({ outcome: 'started' });
    await say(c, word);
    await say(c, word);
    expect(heard()).toEqual(['target', 'target', 'target', 'target']);

    const starter = await live('starter', { type: 'manual' }, 'once_ever', { channel: 'instagram' });
    await q('UPDATE instagram_accounts SET ice_breakers=$2 WHERE id=$1', [igAccount, JSON.stringify([{ question: 'Hi', flow_id: starter }])]);
    const person = (await customer()).contact;
    await q(`INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)`,
      [A, person, igAccount, `7${seed}${++counter}`]);
    const ig = { contact: person, conversation: await chat(person, 'instagram') };
    for (let i = 0; i < 2; i += 1) await write(ig, { kind: 'interactive_reply', reply_id: `ib:${starter}`, reply_title: 'Hi' });
    expect([heard(), await runs(starter)]).toEqual([['starter', 'starter'], 2]);
  });

  it('a tag starts the next flow for the same tag when the first is held back', async () => {
    const tag = (await q("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,'VIP','#000000') RETURNING id", [A, user]))[0].id as string;
    const first = await live('tag one', { type: 'tag_added', config: { tag_id: tag } }, 'once_ever');
    const next = await live('tag two', { type: 'tag_added', config: { tag_id: tag } }, 'once_ever');
    const c = await customer();
    const add = () => inA(() => startTagAddedFlows({ accountId: A, contactId: c.contact, conversationId: c.conversation, tagId: tag, chainDepth: 0 }));
    expect([await add(), await add(), await add()]).toEqual([{ outcome: 'started', flowId: first }, { outcome: 'started', flowId: next }, { outcome: 'none' }]);
    expect(heard()).toEqual(['tag one', 'tag two']);
  });

  it('events, dates, schedules, the public API and contact events are limited', async () => {
    const c = await customer();
    const order = await live('order', { type: 'order_paid' }, 24);
    const event = () => inA(() => startFlowsForEvent({ accountId: A, conversationId: c.conversation, intentKey: `test:${randomUUID()}:flows`,
      event: { id: randomUUID(), account_id: A, type: 'order.paid', contact_id: c.contact, data: {} } as unknown as DomainEventRow }));
    expect([await event(), await event(), await runs(order)]).toEqual([1, 0, 1]);

    const everyMessage = await live('message', { type: 'message_received' }, 24);
    const at = Date.now();
    const received = (minute: number) => inA(() => handleFlowContactEvent(A, { kind: 'message_received', contactId: c.contact,
      conversationId: c.conversation, eventId: randomUUID(), at: at + minute * 60_000 }));
    expect([await received(0), await received(5), await runs(everyMessage)]).toEqual([1, 0, 1]);

    const field = (await q("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,'Birthday','date') RETURNING id", [A, user]))[0].id;
    const date = await forceLive('date', { type: 'contact_date', config: { field_id: field, yearly: true, hour: 9 } }, 365 * DAY);
    const onDay = (occurrence: string) => inA(() => handleFlowDateStart(A, { flowId: date, contactId: c.contact, occurrence }));
    // The same day again is a repeated job, not a second start.
    expect([await onDay('2026-12-01'), await onDay('2026-12-01'), await onDay('2026-12-02')]).toEqual(['started', 'duplicate', 'held']);

    const schedule = await forceLive('schedule', { type: 'schedule' }, 'once_ever');
    const slot = (hour: string) => inA(() => handleFlowScheduleStart(A, { flowId: schedule, contactId: c.contact, slot: `2026-12-01T${hour}:00:00.000Z` }));
    expect([await slot('09'), await slot('10'), await runs(schedule)]).toEqual(['started', 'held', 1]);

    const api = await live('api', { type: 'manual' }, 24);
    for (let i = 0; i < 2; i += 1) await inA(() => handleApiStartFlowJob(A, { contactId: c.contact, conversationId: c.conversation, flowId: api,
      request: randomUUID().replace(/-/g, '') }));
    expect(await runs(api)).toBe(1);
  });

  it('starts at the same moment let one person in once, on two chats and beside each other', async () => {
    const both = await live('both', { type: 'manual' }, 24);
    const open = await live('open', { type: 'manual' });
    const message = await live('message', { type: 'message_received' }, 24);
    for (let round = 0; round < 6; round += 1) {
      const c = await customer();
      const other = { contact: c.contact, conversation: await chat(c.contact, 'whatsapp', secondNumber) };
      const outcomes = await Promise.all([c, other].map((x) => explicit(x, both, true)));
      expect(outcomes.map((o) => o.outcome).sort()).toEqual(['held', 'started']);
      // Without a limit both chats start: the active-run index alone does not keep them apart.
      expect((await Promise.all([c, other].map((x) => explicit(x, open, true)))).map((o) => o.outcome)).toEqual(['started', 'started']);
      const events = await Promise.all([1, 2, 3, 4].map((n) => inA(() => startEventRun({ accountId: A, flowId: message, contactId: c.contact,
        conversationId: c.conversation, startKey: `event:${round}:${n}` }))));
      expect(events.sort()).toEqual(['held', 'held', 'held', 'started']);
      expect([await runs(both, c.contact), await runs(message, c.contact)]).toEqual([1, 1]);
    }
  });

  it('a comment by a held-back person gets no message and no public reply; the next flow may answer', async () => {
    const trigger = { type: 'ig_comment', config: { post_scope: 'any', public_replies: ['Look at your messages'] } };
    const nodes: Node[] = [['start', 'start', { next_node_key: 'pr' }], ['pr', 'ig_private_reply', { text: 'Here it is', next_node_key: '' }]];
    const limited = await live('comment', trigger, 24, { channel: 'instagram', nodes });
    const next = await live('comment next', { type: 'ig_comment', config: { post_scope: 'any' } }, undefined, { channel: 'instagram',
      nodes: [nodes[0], ['pr', 'ig_private_reply', { text: 'From the next', next_node_key: '' }]] });
    const commenter = `9${seed}${++counter}`;
    const comment = async () => (await q(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid,private_reply_status)
      VALUES($1,$2,$3,$4,$5,'queued') RETURNING id`, [A, igAccount, `18${seed}${++counter}`, `17${seed}`, commenter]))[0].id as string;
    const job = (eventId: string, flows: string[]) => inA(() => runCommentFlowJob(A, { eventId, flows: flows.map((flowId) => ({ flowId, check: false })), fallbackRuleId: null }));
    const event = async (id: string) => (await q('SELECT private_reply_status AS status,flow_run_id,public_reply_id FROM instagram_comment_events WHERE id=$1', [id]))[0];

    const first = await comment();
    expect(await job(first, [limited])).toBe('flow');
    expect(heard().sort()).toEqual(['Here it is', 'public:Look at your messages']);
    const again = await comment();
    expect(await job(again, [limited])).toBe('no_rule');
    expect([heard(), await runs(limited), await event(again)]).toEqual([[], 1, { status: 'no_rule', flow_run_id: null, public_reply_id: null }]);
    expect(await job(await comment(), [limited, next])).toBe('flow');
    expect(heard()).toEqual(['From the next']);

    // A job that stopped after writing its run but before linking the comment carries that run on: it is not held back by it.
    await age(limited, 25);
    const crashed = await comment();
    const { contact_id: contact, conversation_id: conversation, flow_version_id: version, vars } = (await q(
      'SELECT contact_id,conversation_id,flow_version_id,vars FROM flow_runs WHERE flow_id=$1', [limited]))[0];
    await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,flow_version_id,vars)
      SELECT $1,$2,$3,$4,$5,'active','start',$6,$7::jsonb || jsonb_build_object('ig_comment_event_id',e.id,'ig_comment_id',e.comment_id)
      FROM instagram_comment_events e WHERE e.id=$8`, [A, limited, user, contact, conversation, version, JSON.stringify(vars), crashed]);
    expect(await job(crashed, [limited])).toBe('flow');
    expect([heard(), await runs(limited)]).toEqual([['Here it is'], 2]);
  });
});
