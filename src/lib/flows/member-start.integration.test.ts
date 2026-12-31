// A05 (140) on PostgreSQL: starting a flow, rule or sequence from the chat, through the real route, session and job
// handler. Meta's HTTP call and webhook delivery are the only fakes.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

/** Runs after the chat was handed back to the bot and before anything starts. */
const between = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
vi.mock('@/lib/whatsapp/quick-reply-actions', async (load) => {
  const real = await load<typeof import('@/lib/whatsapp/quick-reply-actions')>();
  const withBotHandedBack: typeof real.withBotHandedBack = (db, chat, start) => real.withBotHandedBack(db, chat, async () => { await between.run?.(); return start(); });
  return { ...real, withBotHandedBack };
});

import { GET, POST } from '@/app/api/conversations/[id]/start/route';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { mergeContacts } from '@/lib/contacts/merge';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { claimJob, finishJob, type Job } from '@/lib/jobs/queue';
import { withJobScope } from '@/lib/jobs/scope';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { withBotHandedBack } from '@/lib/whatsapp/quick-reply-actions';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import type { MemberStartItem, MemberStartList } from './member-start';

type Node = [key: string, type: string, config: Record<string, unknown>];
type Step = { type: string; config?: Record<string, unknown>; children?: { yes?: Step[]; no?: Step[] } };
const say = (text: string): Node[] => [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text, next_node_key: '' }]];
const ask: Node[] = [['start', 'start', { next_node_key: 'ask' }],
  ['ask', 'send_buttons', { text: 'Which?', buttons: [{ reply_id: 'a', title: 'A', next_node_key: 'end' }] }], ['end', 'end', {}]];
const template: Node = ['tpl', 'send_template', { template_name: 'back', language: 'en', next_node_key: '' }];

describe.skipIf(!fixtureDatabaseUrls())('Start from the chat (PostgreSQL)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: string, author: string, agent: FixtureUser;
  let counter = 0;
  /** Every text Meta was asked to send, and what Meta answers. */
  const sent: string[] = [];
  let meta: () => Response | Promise<Response>;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;

  async function flow(nodes: Node[], o: { account?: string; status?: string; trigger?: string; scope?: string; number?: string; policy?: object } = {}) {
    const account = o.account ?? a;
    const flowId = await id(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope,whatsapp_config_id,fallback_policy)
      VALUES($1,$2,$3,'draft',$4,'{}','start',$5,$6,$7)`, [account, account === a ? author : pair.b.users.owner.userId, `Flow ${++counter}`, o.trigger ?? 'manual', o.scope ?? 'whatsapp', o.number ?? null, o.policy ?? {}]);
    await q(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      SELECT account_id,id,1,trigger_type,trigger_config,'start',fallback_policy,channel_scope,$2::jsonb,user_id FROM flows WHERE id=$1 RETURNING id)
      UPDATE flows SET status=$3,published_version_id=(SELECT id FROM v) WHERE id=$1`,
    [flowId, JSON.stringify(nodes.map(([node_key, node_type, config]) => ({ node_key, node_type, config }))), o.status ?? 'active']);
    return flowId;
  }
  async function rule(steps: Step[]) {
    const ruleId = await id("INSERT INTO automations(account_id,user_id,name,trigger_type,is_active) VALUES($1,$2,$3,'new_message_received',true)", [a, author, `Rule ${++counter}`]);
    const add = async (list: Step[], parent: string | null, branch: string | null) => {
      for (const [position, step] of list.entries()) {
        const stepId = await id('INSERT INTO automation_steps(account_id,automation_id,parent_step_id,branch,step_type,step_config,position) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [a, ruleId, parent, branch, step.type, step.config ?? {}, position]);
        await add(step.children?.yes ?? [], stepId, 'yes');
        await add(step.children?.no ?? [], stepId, 'no');
      }
    };
    await add(steps, null, null);
    return ruleId;
  }
  const sequence = (status = 'active', channel = 'whatsapp') =>
    id('INSERT INTO sequences(account_id,name,channel,status) VALUES($1,$2,$3,$4)', [a, `Sequence ${++counter}`, channel, status]);

  /** A chat a person has taken: the customer wrote `hoursAgo`, the bot is paused. */
  async function chat(o: { hoursAgo?: number; pausedUntil?: string; contact?: Record<string, unknown>; assignee?: string } = {}) {
    const contact = await id('INSERT INTO contacts(account_id,user_id,phone,name,blocked_at,opted_out_at) VALUES($1,$2,$3,$4,$5,$6)',
      [a, author, `1507${String(Date.now()).slice(-6)}${++counter}`, 'Asha', o.contact?.blocked_at ?? null, o.contact?.opted_out_at ?? null]);
    const conversation = await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5)',
      [a, author, contact, pair.a.whatsappConfigId, o.assignee ?? null]);
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
      VALUES($1,$2,'customer','text','hi',$3,now() - make_interval(hours => $4))`, [a, conversation, `in.${randomUUID()}`, o.hoursAgo ?? 1]);
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.pause_explicit','on',true)");
      await client.query('UPDATE conversations SET bot_paused=true,bot_paused_until=$2,bot_paused_by=$3 WHERE id=$1',
        [conversation, o.pausedUntil ?? null, agent.userId]);
      await client.query('COMMIT');
    } finally { client.release(); }
    return { contact, conversation };
  }
  const paused = async (conversation: string) => (await q('SELECT bot_paused FROM conversations WHERE id=$1', [conversation]))[0].bot_paused as boolean;
  const runs = async (flowId: string) => q('SELECT status,vars FROM flow_runs WHERE flow_id=$1', [flowId]);
  /** A colleague's reply as the app stores it: the message, and the bot paused. */
  const colleague = async (conversation: string) => {
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'agent','text','I am here',$3)", [a, conversation, `out.${randomUUID()}`]);
    await q('UPDATE conversations SET bot_paused=true,updated_at=now() WHERE id=$1', [conversation]);
  };

  /** An owner asks for Clear messages or Delete chat. Its own job is not worked here. */
  const clear = async (conversation: string, action: 'clear' | 'delete' = 'clear') =>
    expect(await requestChatDelete({ accountId: a, userId: author, role: 'owner' }, conversation, action)).toBe(true);
  /** Makes the starts of this chat older than the minute in which the same one is refused. */
  const minutePassed = (conversation: string) =>
    q("UPDATE audit_logs SET created_at=created_at - interval '61 seconds' WHERE account_id=$1 AND action='conversation.automation_started' AND metadata->>'conversation_id'=$2", [a, conversation]);

  const url = (conversation: string) => `https://crm.tenancy.test/api/conversations/${conversation}/start`;
  async function list(conversation: string, user = agent) {
    const response = await callRoute(GET, await signedRequest(user, 'GET', url(conversation)), { id: conversation });
    return { status: response.status, body: await response.json() as MemberStartList };
  }
  const reasonOf = async (conversation: string, target: string) => {
    const { body } = await list(conversation);
    const found = [...body.flows, ...body.rules, ...body.sequences].find((item: MemberStartItem) => item.id === target);
    return found ? found.reason : 'not listed';
  };
  async function press(conversation: string, kind: string, target: string, o: { user?: FixtureUser; request?: string } = {}) {
    const response = await callRoute(POST, await signedRequest(o.user ?? agent, 'POST', url(conversation),
      { kind, id: target, request_id: o.request ?? randomUUID() }), { id: conversation });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const queued = (conversation: string) => q("SELECT id::text AS id,type,tenant_id::text AS tenant_id,payload,max_attempts FROM jobs WHERE type='flow.member_start' AND payload->>'conversationId'=$1 ORDER BY created_at", [conversation]);
  /** Runs the chat's queued starts through the worker's own handler, as often as asked. */
  async function work(conversation: string, times = 1) {
    const jobs = await queued(conversation);
    for (let i = 0; i < times; i++) for (const job of jobs)
      await handleJob({ ...job, attempts: i + 1, lease_token: randomUUID(), lane_key: null } as Job);
    return jobs.length;
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'member-start' });
    a = pair.a.accountId;
    author = pair.a.users.owner.userId;
    agent = pair.a.users.agent;
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INBOX_START_AUTOMATION_ENABLED', 'true');
    sent.length = 0;
    between.run = null;
    meta = () => Response.json({ messages: [{ id: `wamid.start.${randomUUID()}` }] });
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: { body: string }; type?: string };
      sent.push(body.text?.body ?? body.type ?? '');
      return meta();
    });
    await q('DELETE FROM auth_rate_limits WHERE key = ANY($1)', [[agent.userId, pair.a.users.admin.userId].flatMap((user) => ['memberStart', 'memberStartList'].map((name) => rateLimitStorageKey(`${name}:${user}`, 60_000)))]);
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [a]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a double click and a repeated job start one run, the bot answers again, and the audit row holds ids only', async () => {
    const target = await flow(say('hello from the flow'), { policy: { entry_limit: 'once_ever' } });
    const { conversation } = await chat();
    const request = randomUUID();
    const answers = await Promise.all([press(conversation, 'flow', target, { request }), press(conversation, 'flow', target, { request })]);
    expect(answers).toEqual([1, 2].map(() => ({ status: 202, body: { queued: true, request_id: request } })));
    expect(await work(conversation, 3)).toBe(1);
    expect(sent).toEqual(['hello from the flow']);
    expect(await runs(target)).toHaveLength(1);
    expect(await paused(conversation)).toBe(false);
    // The run is over; the same press still starts nothing new.
    expect((await press(conversation, 'flow', target, { request })).status).toBe(202);
    expect(await work(conversation)).toBe(1);
    expect(await runs(target)).toHaveLength(1);
    expect(await q("SELECT user_id::text AS user_id,resource_id,metadata FROM audit_logs WHERE account_id=$1 AND action='conversation.automation_started' AND metadata->>'conversation_id'=$2", [a, conversation]))
      .toEqual([{ user_id: agent.userId, resource_id: target, metadata: { conversation_id: conversation, kind: 'flow', request_id: request } }]);
    // The same id for something else is a mistake of the caller, not a second start.
    expect(await press(conversation, 'flow', await flow(say('other')), { request })).toMatchObject({ status: 409, body: { code: 'request_id_reused' } });
    // The window shows when the flow last ran; a member may start it again (its entry limit does not hold).
    expect((await list(conversation)).body.flows.find((f) => f.id === target)).toMatchObject({ reason: null, last_started_at: expect.stringMatching(/^\d{4}-.*Z$/) });
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true');
    await minutePassed(conversation);
    expect((await press(conversation, 'flow', target)).status).toBe(202);
    await work(conversation);
    expect(await runs(target)).toHaveLength(2);
  });

  it('the same one pressed by two members starts once; a minute later it starts again', async () => {
    const targets = { flow: await flow(say('hi')), rule: await rule([{ type: 'send_message', config: { text: 'hi' } }]), sequence: await sequence() };
    for (const [kind, target] of Object.entries(targets)) {
      const { conversation } = await chat();
      const requests = [randomUUID(), randomUUID()];
      const members = [agent, pair.a.users.admin];
      const answers = await Promise.all(requests.map((request, i) => press(conversation, kind, target, { request, user: members[i] })));
      expect(answers.map((x) => x.status).sort()).toEqual([202, 409]);
      const won = answers.findIndex((x) => x.status === 202);
      expect(answers[1 - won].body).toEqual({ error: 'already_running', code: 'already_running', kind, id: target });
      expect(await queued(conversation)).toHaveLength(1);
      expect(await q("SELECT metadata->>'request_id' AS request FROM audit_logs WHERE account_id=$1 AND action='conversation.automation_started' AND metadata->>'conversation_id'=$2", [a, conversation])).toEqual([{ request: requests[won] }]);
      // The same press again is still answered like the first one, and another chat is not held up.
      expect((await press(conversation, kind, target, { request: requests[won], user: members[won] })).status).toBe(202);
      expect((await press((await chat()).conversation, kind, target)).status).toBe(202);
      await minutePassed(conversation);
      expect((await press(conversation, kind, target)).status).toBe(202);
    }
  });

  it('two starts in one chat run one after the other', async () => {
    const { conversation } = await chat();
    await press(conversation, 'flow', await flow(say('first')));
    await press(conversation, 'flow', await flow(say('second')));
    const jobs = await q("SELECT id::text AS id,lane_key FROM jobs WHERE type='flow.member_start' AND lane_key=$1 ORDER BY run_at,id", [`conversation:${conversation}`]);
    expect(jobs).toHaveLength(2);
    const claimed = async () => {
      const mine: Job[] = [];
      for (let job = await claimJob('inbound'); job; job = await claimJob('inbound')) if (job.lane_key === jobs[0].lane_key) mine.push(job);
      return mine;
    };
    const first = await claimed();
    expect(first.map((job) => job.id)).toEqual([jobs[0].id]);
    await finishJob(first[0]);
    expect((await claimed()).map((job) => job.id)).toEqual([jobs[1].id]);
  });

  it('a clear or delete of the chat ends a waiting start, and a press after it starts', async () => {
    const targets = { flow: await flow(say('from the flow')), rule: await rule([{ type: 'send_message', config: { text: 'from the rule' } }]), sequence: await sequence() };
    const begun = async (kind: string, contact: string) => (await q(kind === 'flow' ? 'SELECT id FROM flow_runs WHERE contact_id=$1'
      : kind === 'rule' ? 'SELECT id FROM automation_logs WHERE contact_id=$1' : 'SELECT id FROM sequence_subscriptions WHERE contact_id=$1', [contact])).length;
    for (const [kind, target] of Object.entries(targets)) for (const action of ['clear', 'delete'] as const) {
      const { conversation, contact } = await chat();
      await press(conversation, kind, target);
      await clear(conversation, action);
      await work(conversation, 2);
      expect([kind, await begun(kind, contact), await paused(conversation)]).toEqual([kind, 0, true]);
      expect((await press(conversation, kind, target)).status).toBe(202);
      await work(conversation);
      expect([kind, await begun(kind, contact)]).toEqual([kind, 1]);
    }
    // Asked for at the moment the bot already has the chat back: nothing starts, and the bot is paused again.
    sent.length = 0;
    for (const kind of ['flow', 'rule'] as const) {
      const { conversation, contact } = await chat();
      await press(conversation, kind, targets[kind]);
      let during: boolean | undefined;
      between.run = async () => { during = await paused(conversation); await clear(conversation); };
      await work(conversation);
      between.run = null;
      expect([kind, during, await begun(kind, contact), await paused(conversation)]).toEqual([kind, false, 0, true]);
    }
    expect(sent).toEqual([]);
  });

  it('a contact merge before a repeat: nothing runs twice, and a rule not yet run is for the kept contact', async () => {
    const target = await rule([{ type: 'send_message', config: { text: 'from the rule' } }]);
    const logs = async (...contacts: string[]) => (await q('SELECT contact_id::text AS contact FROM automation_logs WHERE automation_id=$1 AND contact_id=ANY($2)', [target, contacts])).map((x) => x.contact);
    const merge = async (merged: string) => {
      // Without a number of its own; the merge gives it the customer's.
      const keep = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha kept')", [a, author]);
      await mergeContacts({ accountId: a, userId: author, role: 'owner' }, keep, merged);
      return keep;
    };
    // The worker stopped in the middle, then the merge: the repeat still finds the first try.
    const stopped = await chat(), request = randomUUID();
    await press(stopped.conversation, 'rule', target, { request });
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a, `${a}:contact-event:${target}:${stopped.contact}:${request}`]);
    const kept = await merge(stopped.contact);
    await expect(work(stopped.conversation)).rejects.toThrow(/reconciliation/);
    expect(await logs(kept, stopped.contact)).toEqual([]);

    const waiting = await chat();
    await press(waiting.conversation, 'rule', target);
    const keep = await merge(waiting.contact);
    await work(waiting.conversation, 2);
    expect(await logs(keep, waiting.contact)).toEqual([keep]);
    expect(sent).toEqual(['from the rule']);

    const done = await chat(), aFlow = await flow(say('from the flow'));
    await press(done.conversation, 'flow', aFlow);
    await work(done.conversation);
    await merge(done.contact);
    await work(done.conversation);
    expect(await runs(aFlow)).toHaveLength(1);
  });

  it('the list has the active ones for this chat only', async () => {
    const other = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,'waba',$4,'connected')",
      [a, author, `other-${randomUUID()}`, (await q('SELECT access_token FROM whatsapp_config WHERE id=$1', [pair.a.whatsappConfigId]))[0].access_token]);
    const shown = await flow(say('x')), anyChannel = await flow(say('x'), { scope: 'any', number: pair.a.whatsappConfigId });
    const hidden = { paused: await flow(say('x'), { status: 'paused' }), instagram: await flow(say('x'), { scope: 'instagram' }),
      number: await flow(say('x'), { number: other }), comment: await flow(say('x'), { scope: 'any', trigger: 'ig_comment' }), foreign: await flow(say('x'), { account: pair.b.accountId }) };
    const aRule = await rule([{ type: 'send_message', config: { text: 'x' } }]);
    const seq = await sequence(), draft = await sequence('draft'), insta = await sequence('active', 'instagram');
    const { conversation } = await chat();
    const { status, body } = await list(conversation);
    expect(status).toBe(200);
    expect(body).toMatchObject({ channel: 'whatsapp', refusal: null, bot_paused: true, window_open: true });
    expect(body.flows.map((f) => [f.id, f.reason, f.last_started_at])).toEqual([[shown, null, null], [anyChannel, null, null]]);
    expect(body.rules).toContainEqual({ id: aRule, name: expect.any(String), reason: null });
    expect(body.sequences.map((s) => s.id)).toContain(seq);
    expect(body.sequences.map((s) => s.id)).not.toContain(draft);
    expect(body.sequences.map((s) => s.id)).not.toContain(insta);
    // Asked for directly they are refused with their code; another workspace's reads as not found.
    const code = async (target: string) => (await press(conversation, 'flow', target)).body;
    expect(await code(hidden.paused)).toEqual({ error: 'not_active', code: 'not_active', kind: 'flow', id: hidden.paused });
    expect(await code(hidden.instagram)).toMatchObject({ code: 'wrong_channel' });
    expect(await code(hidden.number)).toMatchObject({ code: 'wrong_number' });
    expect(await code(hidden.comment)).toMatchObject({ code: 'needs_comment' });
    expect(await press(conversation, 'flow', hidden.foreign)).toMatchObject({ status: 404, body: { code: 'target_not_found' } });
    expect(await press(conversation, 'rule', shown)).toMatchObject({ status: 404, body: { code: 'target_not_found' } });
    expect(await queued(conversation)).toEqual([]);
  });

  it('a viewer, a hidden chat, another workspace, a request from elsewhere and the switch', async () => {
    const target = await flow(say('no'));
    const mine = await chat(), theirs = await chat({ assignee: pair.a.users.admin.userId });
    expect((await list(mine.conversation, pair.a.users.viewer)).status).toBe(403);
    expect((await press(mine.conversation, 'flow', target, { user: pair.a.users.viewer })).status).toBe(403);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [a]);
    try {
      expect((await list(theirs.conversation)).status).toBe(404);
      expect(await press(theirs.conversation, 'flow', target)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect((await list(theirs.conversation, pair.a.users.admin)).status).toBe(200);
    } finally { await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a]); }
    expect((await list(mine.conversation, pair.b.users.owner)).status).toBe(404);
    expect((await press(mine.conversation, 'flow', target, { user: pair.b.users.owner })).status).toBe(404);
    const forged = await signedRequest(agent, 'POST', url(mine.conversation), { kind: 'flow', id: target, request_id: randomUUID() });
    forged.headers.delete('x-csrf-token');
    expect((await callRoute(POST, forged, { id: mine.conversation })).status).toBe(403);
    expect(await queued(mine.conversation)).toEqual([]);

    expect((await press(mine.conversation, 'flow', target)).status).toBe(202);
    vi.stubEnv('INBOX_START_AUTOMATION_ENABLED', '');
    expect((await list(mine.conversation)).status).toBe(404);
    expect((await press(mine.conversation, 'flow', target)).status).toBe(404);
    // Turned off while a start waits: it ends, and the chat stays with the person.
    await work(mine.conversation);
    expect(await runs(target)).toEqual([]);
    expect(await paused(mine.conversation)).toBe(true);
  });

  it('another flow already runs, and a blocked or opted-out customer', async () => {
    const waiting = await flow(ask), second = await flow(say('second'));
    const { conversation } = await chat();
    await press(conversation, 'flow', waiting);
    // Queued before the first one runs: the job finds the other flow and leaves it alone.
    await press(conversation, 'flow', second);
    await work(conversation);
    expect([await runs(waiting), await runs(second)].map((r) => r.length).sort()).toEqual([0, 1]);
    if ((await runs(waiting)).length) {
      expect(await reasonOf(conversation, second)).toBe('flow_running');
      expect(await press(conversation, 'flow', second)).toMatchObject({ status: 409, body: { code: 'flow_running', kind: 'flow', id: second } });
    }
    for (const [contact, code] of [[{ blocked_at: new Date() }, 'contact_blocked'], [{ opted_out_at: new Date() }, 'contact_opted_out']] as const) {
      const refused = await chat({ contact });
      expect((await list(refused.conversation)).body).toMatchObject({ refusal: code });
      expect(await reasonOf(refused.conversation, second)).toBe(code);
      expect(await press(refused.conversation, 'flow', second)).toMatchObject({ status: 409, body: { code } });
    }
  });

  it('a closed window: only what begins with a template on every path', async () => {
    const plain = await flow(say('free text'));
    const good = await flow([['start', 'start', { next_node_key: 'tpl' }], template]);
    const half = await flow([['start', 'start', { next_node_key: 'if' }], ['if', 'condition', { true_next: 'tpl', false_next: 'say' }], template, say('x')[1]]);
    const goodRule = await rule([{ type: 'send_template', config: { template_name: 'back' } }]);
    const badRule = await rule([{ type: 'condition', config: {}, children: { yes: [{ type: 'send_template' }] } }, { type: 'send_message' }]);
    const seq = await sequence();
    const { conversation } = await chat({ hoursAgo: 25 });
    expect((await list(conversation)).body).toMatchObject({ refusal: null, window_open: false });
    for (const [target, reason] of [[plain, 'needs_template'], [good, null], [half, 'needs_template'], [goodRule, null], [badRule, 'needs_template'], [seq, null]] as const)
      expect(await reasonOf(conversation, target)).toBe(reason);
    expect(await press(conversation, 'flow', half)).toMatchObject({ status: 409, body: { code: 'needs_template' } });
    expect((await press(conversation, 'flow', good)).status).toBe(202);

    // The window closes while the start waits.
    const late = await chat();
    expect((await press(late.conversation, 'flow', plain)).status).toBe(202);
    await q("UPDATE messages SET created_at=now()-interval '25 hours' WHERE conversation_id=$1", [late.conversation]);
    await work(late.conversation);
    expect(await runs(plain)).toEqual([]);
    expect(await paused(late.conversation)).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a colleague who writes first keeps the chat, and one who writes meanwhile stops the bot', async () => {
    const target = await flow(say('from the bot'));
    const before = await chat();
    await press(before.conversation, 'flow', target);
    await colleague(before.conversation);
    await work(before.conversation);
    expect(await runs(target)).toEqual([]);
    expect(await paused(before.conversation)).toBe(true);
    expect(sent).toEqual([]);

    const two = await flow([['start', 'start', { next_node_key: 'one' }], ['one', 'send_message', { text: 'one', next_node_key: 'two' }], ['two', 'send_message', { text: 'two', next_node_key: '' }]]);
    const during = await chat();
    await press(during.conversation, 'flow', two);
    const answer = meta;
    meta = async () => { meta = answer; await colleague(during.conversation); return answer(); };
    await work(during.conversation);
    expect(sent).toEqual(['one']);
    expect(await paused(during.conversation)).toBe(true);

    // Between the hand-back and the start: the colleague's own pause stays, not ours from before.
    const halfway = await chat({ pausedUntil: new Date(Date.now() + 3_600_000).toISOString() });
    await withJobScope({ accountId: a, role: 'owner' }, () => withBotHandedBack(databaseAdmin(), { accountId: a, conversationId: halfway.conversation, contactId: halfway.contact },
      async () => { await colleague(halfway.conversation); return { outcome: 'unavailable' }; }));
    expect(await q('SELECT bot_paused,bot_paused_until FROM conversations WHERE id=$1', [halfway.conversation])).toEqual([{ bot_paused: true, bot_paused_until: null }]);
  });

  it('a start that fails pauses the bot again, and a pause with an end keeps its end', async () => {
    const target = await flow(say('refused by Meta'));
    const { conversation } = await chat();
    await press(conversation, 'flow', target);
    meta = () => Response.json({ error: { message: 'no', code: 100 } }, { status: 400 });
    await work(conversation, 2);
    expect((await q('SELECT status FROM flow_runs WHERE conversation_id=$1', [conversation])).map((r) => r.status)).toEqual(['failed']);
    expect(await paused(conversation)).toBe(true);

    // Nothing ran at all (the flow was switched off at this moment, or the database did not answer).
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const starts: (() => Promise<{ outcome: string }>)[] = [async () => ({ outcome: 'unavailable' }), async () => { throw new Error('no answer'); }];
    for (const pausedUntil of [undefined, until]) for (const start of starts) {
      const c = await chat({ pausedUntil });
      let during: boolean | undefined;
      await withJobScope({ accountId: a, role: 'owner' }, () => withBotHandedBack(databaseAdmin(), { accountId: a, conversationId: c.conversation, contactId: c.contact },
        async () => { during = await paused(c.conversation); return start(); })).catch(() => undefined);
      expect(during).toBe(false);
      const [row] = await q('SELECT bot_paused,bot_paused_until,bot_paused_by::text AS by FROM conversations WHERE id=$1', [c.conversation]);
      expect([row.bot_paused, row.bot_paused_until?.toISOString(), row.by]).toEqual([true, pausedUntil, pausedUntil ? agent.userId : null]);
    }
  });

  it('a rule runs once: after a send without an answer, and after a worker that stopped in the middle', async () => {
    const target = await rule([{ type: 'send_message', config: { text: 'from the rule' } }]);
    const unclear = await chat();
    await press(unclear.conversation, 'rule', target);
    meta = () => { throw new TypeError('socket closed'); };
    await work(unclear.conversation, 3).catch(() => undefined);
    const tries = sent.length;
    meta = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
    await work(unclear.conversation, 2).catch(() => undefined);
    expect(sent).toHaveLength(tries);
    expect(await q('SELECT id FROM automation_logs WHERE automation_id=$1 AND contact_id=$2', [target, unclear.contact])).toHaveLength(1);

    const stopped = await chat();
    const request = randomUUID();
    await press(stopped.conversation, 'rule', target, { request });
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a, `${a}:contact-event:${target}:${stopped.contact}:${request}`]);
    // It stopped after the bot had the chat back.
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [stopped.conversation]);
    await expect(work(stopped.conversation)).rejects.toThrow(/reconciliation/);
    expect(await q('SELECT id FROM automation_logs WHERE automation_id=$1 AND contact_id=$2', [target, stopped.contact])).toEqual([]);
    expect(await paused(stopped.conversation)).toBe(true);
    // A bot that was on when the member pressed stays on.
    const on = await chat(), other = randomUUID();
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [on.conversation]);
    await press(on.conversation, 'rule', target, { request: other });
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a, `${a}:contact-event:${target}:${on.contact}:${other}`]);
    await expect(work(on.conversation)).rejects.toThrow(/reconciliation/);
    expect(await paused(on.conversation)).toBe(false);

    sent.length = 0;
    const good = await chat();
    await press(good.conversation, 'rule', target);
    await work(good.conversation, 2);
    expect(sent).toEqual(['from the rule']);
    expect(await paused(good.conversation)).toBe(false);
  });

  it('a repeat that is refused after a worker stopped pauses the bot again', async () => {
    const aFlow = await flow(say('no')), aRule = await rule([{ type: 'send_message', config: { text: 'no' } }]);
    const run = async (conversation: string, target: string, attempts: number) => {
      const job = (await queued(conversation)).find((j) => j.payload.targetId === target);
      await handleJob({ ...job, attempts, lease_token: randomUUID(), lane_key: null } as Job);
      return paused(conversation);
    };
    /** Pressed while paused; the worker stopped after the bot had the chat back. */
    const handedBack = async (kind: string, target: string) => {
      const c = await chat();
      expect((await press(c.conversation, kind, target)).status).toBe(202);
      await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [c.conversation]);
      return c;
    };
    for (const [kind, target] of [['flow', aFlow], ['rule', aRule]] as const) {
      const optedOut = await handedBack(kind, target);
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [optedOut.contact]);
      // A first try handed nothing back, so whoever turned the bot on keeps it on.
      expect([kind, await run(optedOut.conversation, target, 1)]).toEqual([kind, false]);
      expect([kind, await run(optedOut.conversation, target, 2)]).toEqual([kind, true]);

      const off = await handedBack(kind, target);
      vi.stubEnv('INBOX_START_AUTOMATION_ENABLED', '');
      expect([kind, await run(off.conversation, target, 2)]).toEqual([kind, true]);
      vi.stubEnv('INBOX_START_AUTOMATION_ENABLED', 'true');
    }
    expect(sent).toEqual([]);

    const waiting = await flow(ask);
    const { conversation } = await handedBack('flow', aFlow);
    await press(conversation, 'flow', waiting);
    await run(conversation, waiting, 1);
    expect(await run(conversation, aFlow, 2)).toBe(false);
    expect([(await runs(waiting)).map((r) => r.status), await runs(aFlow)]).toEqual([['active'], []]);
  });

  it('a sequence starts once, leaves the pause alone, and one that runs is left as it is', async () => {
    const target = await sequence();
    const { conversation, contact } = await chat();
    const subscription = () => q('SELECT status,subscribed_at FROM sequence_subscriptions WHERE sequence_id=$1 AND contact_id=$2', [target, contact]);
    await press(conversation, 'sequence', target);
    await work(conversation, 2);
    const [first] = await subscription();
    expect(first.status).toBe('active');
    expect(await paused(conversation)).toBe(true);
    expect(await reasonOf(conversation, target)).toBe('already_running');
    expect(await press(conversation, 'sequence', target)).toMatchObject({ status: 409, body: { code: 'already_running' } });
    // The customer left it; a late repeat of the first job does not bring them back.
    await q("UPDATE sequence_subscriptions SET status='unsubscribed',ended_at=now(),next_due_at=NULL WHERE sequence_id=$1", [target]);
    await work(conversation);
    expect(await subscription()).toEqual([{ status: 'unsubscribed', subscribed_at: first.subscribed_at }]);
  });

  it('thirty a minute for each member', async () => {
    const { conversation } = await chat();
    const answers = [];
    for (let i = 0; i < 31; i++) answers.push((await press(conversation, 'flow', randomUUID(), { user: pair.a.users.admin })).status);
    expect(answers.slice(0, 30)).toEqual(Array(30).fill(404));
    expect(answers[30]).toBe(429);
  });
});
