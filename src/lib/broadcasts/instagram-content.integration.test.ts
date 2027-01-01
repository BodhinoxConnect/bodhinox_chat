// Backlog 69 on PostgreSQL, through the real routes, roles, row-level security, worker job and flow engine: an Instagram campaign that
// sends a saved card or button message or starts a flow, now or later. Meta's HTTP call is the only fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/webhooks/deliver', async (load) => ({ ...(await load<object>()), dispatchWebhookEvent: vi.fn(async () => {}) }));

import { compileAudienceFilter, parseAudienceFilter } from '@/lib/audience/filter';
import { previewAudience } from '@/lib/audience/segments';
import { withTenant } from '@/lib/db/tenant';
import { GET, POST } from '@/app/api/broadcasts/instagram/route';
import { POST as ESTIMATE } from '@/app/api/broadcasts/instagram/estimate/route';
import { DELETE as CANCEL, PATCH as MOVE } from '@/app/api/broadcasts/[id]/schedule/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { broadcastIntentKey, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/broadcast-core';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { IG_FAILURE } from './instagram';
import { INSTAGRAM_CONTENT_KEY } from './instagram-content-flag';
import { IG_FLOW_NOTE } from './instagram-sent';
import { cancelRemainingBroadcast, pauseBroadcast } from './pause';

const ENV = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '1000000001', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  INSTAGRAM_LIMIT_PROTECTION_ENABLED: 'true', INSTAGRAM_CAMPAIGN_CONTENT_ENABLED: 'true' };
const HOUR = 3_600_000, seed = String(Date.now()).slice(-8);
const CARDS = { cards: [{ title: 'Red saree', subtitle: 'New', imageUrl: 'https://img.example/saree.jpg', buttons: [{ type: 'web_url', title: 'Open', url: 'https://shop.example/saree' }] }] };
const BUTTON = { text: 'Sale today', buttons: [{ type: 'postback', title: 'Tell me', payload: 'reply:Tell me' }] };
type Node = [key: string, type: string, config: Record<string, unknown>];
const SAY: Node[] = [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'From the flow', next_node_key: '' }]];
const SAY_TWICE: Node[] = [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'First', next_node_key: 'more' }], ['more', 'send_message', { text: 'Second', next_node_key: '' }]];
const ASK: Node[] = [['start', 'start', { next_node_key: 'ask' }],
  ['ask', 'send_buttons', { text: 'Which one?', buttons: [{ reply_id: 'a', title: 'A', next_node_key: 'end' }] }], ['end', 'end', {}]];

describe.skipIf(!fixtureDatabaseUrls())('what an Instagram campaign sends, and when (backlog 69)', { timeout: 180_000 }, () => {
  let pair: TenantPair, a = '', owner: FixtureUser, agent: FixtureUser, shop = { id: '', user: '' }, other = { id: '', user: '' };
  let n = 0;
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, params))[0].id as string;
  const digits = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;
  /** Every message Meta was asked to send. */
  const asked: { to: string; message: Record<string, unknown> }[] = [];
  let meta: () => Response | Promise<Response>;

  const call = async (handler: unknown, user: FixtureUser, method: string, path: string, body?: unknown, params: Record<string, string> = {}) => {
    const response = await callRoute(handler as never, await signedRequest(user, method, path, body), params);
    return { status: response.status, body: await response.json() };
  };
  const create = (body: Record<string, unknown>, user = owner) => call(POST, user, 'POST', '/api/broadcasts/instagram', { name: 'Sale', text: '', ...body });
  const made = async (body: Record<string, unknown>, user = owner) => {
    const answer = await create(body, user);
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 202 });
    return answer.body.id as string;
  };
  const count = async (body: Record<string, unknown>, user = owner) => (await call(ESTIMATE, user, 'POST', '/api/broadcasts/instagram/estimate', body)).body;

  const template = (payload: object, account = a, by = owner.userId) => one('INSERT INTO instagram_message_templates(account_id,name,kind,payload,created_by) VALUES($1,$2,$3,$4,$5)',
    [account, `Saved ${++n}`, 'cards' in payload ? 'cards' : 'button', JSON.stringify(payload), by]);
  const flow = async (nodes: Node[], o: { account?: string; by?: string; status?: string; trigger?: string; scope?: string; policy?: object } = {}) => {
    const id = await one(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope,fallback_policy)
      VALUES($1,$2,$3,'draft',$4,'{}','start',$5,$6)`, [o.account ?? a, o.by ?? owner.userId, `Flow ${++n}`, o.trigger ?? 'manual', o.scope ?? 'instagram', o.policy ?? {}]);
    await q(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      SELECT account_id,id,1,trigger_type,trigger_config,'start',fallback_policy,channel_scope,$2::jsonb,user_id FROM flows WHERE id=$1 RETURNING id)
      UPDATE flows SET status=$3,published_version_id=(SELECT id FROM v) WHERE id=$1`,
    [id, JSON.stringify(nodes.map(([node_key, node_type, config]) => ({ node_key, node_type, config }))), o.status ?? 'active']);
    return id;
  };
  /** People with one tag, each with a chat; `hours`: how long ago each one wrote. */
  const people = async (hours: number[], account = shop) => {
    const tag = await one('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', [a, owner.userId, randomUUID()]);
    const list: { contact: string; chat: string; to: string }[] = [];
    for (const ago of hours) {
      const to = digits('7');
      const contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha Rao')", [a, owner.userId]);
      await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [a, contact, account.id, to]);
      const chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)", [a, owner.userId, contact, account.id]);
      await wrote(chat, ago);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a, contact, tag]);
      list.push({ contact, chat, to });
    }
    return { audience: { type: 'tags', tagIds: [tag] }, list };
  };
  const wrote = (chat: string, hoursAgo: number, at = new Date()) => q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,$4)",
    [a, chat, `in.${randomUUID()}`, new Date(at.getTime() - hoursAgo * HOUR)]);
  /** The worker at a moment: the due jobs of the campaign, and those they queue for a moment later. */
  const work = async (id: string, at = new Date()) => {
    for (let round = 0; round < 4; round++) {
      const now = new Date(at.getTime() + round * 3_000);
      const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2
        RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, now]);
      for (const job of due) await withLeaseScope(() => undefined, () => handleJob({ ...job, lease_token: randomUUID(), lane_key: null }), job.id);
    }
  };
  /** Runs the campaign again from the start, as a repeated job or "Retry failed" would. */
  const again = (id: string, scope: 'pending' | 'failed' = 'pending') => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: a, payload: { broadcastId: id, scope },
    attempts: 1, max_attempts: 5, lease_token: randomUUID(), lane_key: null } as never);
  const states = async (id: string) => Object.fromEntries((await q('SELECT contact_id::text AS c, status, error_message AS m FROM broadcast_recipients WHERE broadcast_id=$1', [id])).map((r) => [r.c, r.m ? `${r.status}: ${r.m}` : r.status]));
  /** How many people a follow-up to campaign `id` would reach, for those who failed and those who did not get it. */
  const followUp = async (id: string) => Promise.all(['failed', 'not_received'].map(async (op) => {
    const segmentId = await one('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4)', [a, owner.userId, `Segment ${++n}`, JSON.stringify({ conditions: [{ field: 'campaign', broadcastId: id, op }] })]);
    return new Set((await q('SELECT contact_id::text AS c FROM broadcast_recipients WHERE broadcast_id=$1', [await followUpTo(segmentId)])).map((r) => r.c));
  }));
  /** A campaign for later to that segment; it is never sent. Nobody at all: refused, so any id without people. */
  const followUpTo = async (segmentId: string) => (await create({ audience: { type: 'segment', segmentId }, text: 'Again', scheduledAt: inHours(1) })).body.id ?? randomUUID();
  const statusOf = async (id: string) => (await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status;
  const intents = (id: string) => q('SELECT status FROM outbound_intents WHERE account_id=$1 AND starts_with(idempotency_key, $2) ORDER BY 1', [a, `${a}:broadcast:${id}:`]);
  /** Makes the chosen time of a scheduled campaign come. */
  const timeComes = async (id: string) => {
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 second' WHERE id=$1", [id]);
    await q("UPDATE jobs SET run_at=now() - interval '1 second' WHERE dedupe_key=$1", [`broadcast:${id}:initial`]);
  };
  const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'igcontent' });
    a = pair.a.accountId; owner = pair.a.users.owner; agent = pair.a.users.agent;
    const add = async () => {
      const user = digits('86');
      return { user, id: await one(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4)`, [a, user, encrypt('test-only-ig-token'), owner.userId]) };
    };
    shop = await add(); other = await add();
  }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    asked.length = 0;
    meta = () => Response.json({ message_id: `mid.${randomUUID()}` });
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.message) asked.push({ to: body.recipient.id, message: body.message });
      return body.message ? meta() : Response.json({});
    }));
    await q('UPDATE instagram_accounts SET sends_paused_until=NULL WHERE account_id=$1', [a]);
    await q('DELETE FROM auth_rate_limits WHERE key = ANY($1)', [[owner, agent].map((u) => rateLimitStorageKey(`campaignEstimate:ig:${u.userId}`, 60_000))]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([a, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('with the switch off nothing new is offered, counted or accepted, and a text goes out as before', async () => {
    const { audience, list } = await people([1]);
    const id = await template(CARDS);
    vi.stubEnv('INSTAGRAM_CAMPAIGN_CONTENT_ENABLED', 'TRUE');
    expect((await call(GET, owner, 'GET', '/api/broadcasts/instagram')).status).toBe(404);
    expect(await count({ audience, scheduledAt: inHours(2) })).toEqual({ onInstagram: 1, eligible: 1 });
    for (const extra of [{ content: { type: 'template', id } }, { text: 'Hi', scheduledAt: inHours(2) }, { text: 'Hi', clientRequestId: randomUUID() }])
      expect((await create({ audience, ...extra })).status).toBe(400);
    const sent = await made({ audience, text: 'Hi {first name}' });
    await work(sent);
    expect(asked).toEqual([{ to: list[0].to, message: { text: 'Hi Asha' } }]);
    expect((await q('SELECT status, message_text, template_variables, scheduled_at FROM broadcasts WHERE id=$1', [sent]))[0])
      .toEqual({ status: 'sent', message_text: 'Hi {first name}', template_variables: null, scheduled_at: null });
  });

  it('offers the saved messages and usable flows of this workspace, to agents and above', async () => {
    const mine = await template(BUTTON), theirs = await template(BUTTON, pair.b.accountId, pair.b.users.owner.userId);
    const live = await flow(SAY), draft = await flow(SAY, { status: 'draft' }), whatsapp = await flow(SAY, { scope: 'whatsapp' }), comment = await flow(SAY, { trigger: 'ig_comment' });
    const foreign = await flow(SAY, { account: pair.b.accountId, by: pair.b.users.owner.userId });
    const { status, body } = await call(GET, agent, 'GET', '/api/broadcasts/instagram');
    expect(status).toBe(200);
    expect(body.templates.map((t: { id: string }) => t.id)).toContain(mine);
    expect(body.templates.map((t: { id: string }) => t.id)).not.toContain(theirs);
    expect(body.flows.map((f: { id: string }) => f.id)).toEqual([live]);
    expect((await call(GET, pair.a.users.viewer, 'GET', '/api/broadcasts/instagram')).status).toBe(403);
    // Refused when the campaign is made too, and nothing is stored.
    const { audience } = await people([1]);
    const before = (await q('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [a]))[0].n;
    for (const content of [{ type: 'template', id: theirs }, { type: 'template', id: live }, ...[draft, whatsapp, comment, foreign, mine].map((id) => ({ type: 'flow', id }))])
      expect((await create({ audience, content })).status).toBe(400);
    expect((await create({ audience, text: 'Hi', content: { type: 'template', id: mine } })).status).toBe(400);
    expect((await create({ audience, content: { type: 'template', id: mine } }, pair.a.users.viewer)).status).toBe(403);
    expect((await q('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [a]))[0].n).toBe(before);
    expect(asked).toEqual([]);
  });

  it('sends the card as it was when the campaign was made, once each, and checks window, STOP and block again', async () => {
    const { audience, list: [fine, late, stopped, blocked] } = await people([1, 1, 1, 1]);
    const saved = await template(CARDS);
    const id = await made({ audience, content: { type: 'template', id: saved } });
    await q('UPDATE instagram_message_templates SET payload=$2 WHERE id=$1', [saved, JSON.stringify({ cards: [{ title: 'Changed' }] })]);
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=$1", [late.chat]);
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [stopped.contact]);
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contact]);
    await work(id);
    await again(id);
    expect(asked).toHaveLength(1);
    expect(asked[0].to).toBe(fine.to);
    expect(asked[0].message).toMatchObject({ attachment: { type: 'template', payload: { template_type: 'generic', elements: [{ title: 'Red saree', image_url: 'https://img.example/saree.jpg' }] } } });
    expect(await states(id)).toEqual({ [fine.contact]: 'sent', [late.contact]: `failed: ${IG_FAILURE.windowClosed}`, [stopped.contact]: `failed: ${IG_FAILURE.optedOut}`, [blocked.contact]: `failed: ${IG_FAILURE.optedOut}` });
    expect(await intents(id)).toEqual([{ status: 'accepted' }]);
    expect(await statusOf(id)).toBe('sent');
    const [row] = await q("SELECT content_type, content_text, interactive_payload AS p FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [fine.chat]);
    expect(row).toMatchObject({ content_type: 'interactive', content_text: 'Red saree', p: { kind: 'cards', broadcast_id: id, broadcast_name: 'Sale', cards: [{ title: 'Red saree', buttons: [{ title: 'Open' }] }] } });
    // A release before this one finds no text and sends nothing.
    expect((await q('SELECT message_text FROM broadcasts WHERE id=$1', [id]))[0].message_text).toBeNull();
  });

  it('an unclear answer for a button message waits for staff and is never sent again by itself', async () => {
    const { audience, list: [person] } = await people([1]);
    const id = await made({ audience, content: { type: 'template', id: await template(BUTTON) } });
    meta = () => { throw new Error('socket hang up'); };
    await work(id);
    expect(await states(id)).toEqual({ [person.contact]: `failed: ${UNCERTAIN_SEND_MESSAGE}` });
    meta = () => Response.json({ message_id: 'mid.late' });
    await again(id, 'failed'); await again(id);
    expect(asked).toHaveLength(1);
    expect(asked[0].message).toMatchObject({ attachment: { payload: { template_type: 'button', text: 'Sale today' } } });
  });

  it('a later campaign: says who could fall out, is made once per request id, and checks each window when its time comes', async () => {
    const { audience, list: [stays, falls, wroteAgain, outside] } = await people([1, 20, 21, 30]);
    const scheduledAt = inHours(10);
    expect(await count({ audience })).toEqual({ onInstagram: 4, eligible: 3 });
    expect(await count({ audience, scheduledAt })).toEqual({ onInstagram: 4, eligible: 3, outByThen: 2 });
    expect(await count({ audience, scheduledAt: inHours(30) })).toMatchObject({ outByThen: 3 });
    const body = { audience, text: 'Hi', scheduledAt, clientRequestId: randomUUID() };
    const answers = await Promise.all([create(body), create(body)]);
    expect(new Set(answers.map((x) => x.body.id)).size).toBe(1);
    const id = answers[0].body.id as string;
    expect(answers.map((x) => x.body.recipients)).toEqual([3, 3]);
    expect(await q("SELECT run_at FROM jobs WHERE type='broadcast.dispatch' AND payload->>'broadcastId'=$1", [id])).toEqual([{ run_at: new Date(scheduledAt) }]);
    expect(await statusOf(id)).toBe('scheduled');
    // An id that another kind of campaign has never answers with that one.
    const foreign = randomUUID();
    await q("INSERT INTO broadcasts(account_id,user_id,name,template_name,status,client_request_id) VALUES($1,$2,'WA','x','sent',$3)", [a, owner.userId, foreign]);
    expect((await create({ ...body, clientRequestId: foreign })).status).toBe(400);
    // Too early: neither the due jobs nor a stray one sends.
    await work(id); await again(id);
    expect(asked).toEqual([]);
    for (const person of [falls, wroteAgain]) await q("UPDATE messages SET created_at=now() - interval '30 hours' WHERE conversation_id=$1", [person.chat]);
    await wrote(wroteAgain.chat, 0.1);
    await timeComes(id);
    await work(id);
    expect(asked.map((x) => x.to).sort()).toEqual([stays.to, wroteAgain.to].sort());
    expect(await states(id)).toEqual({ [stays.contact]: 'sent', [wroteAgain.contact]: 'sent', [falls.contact]: `failed: ${IG_FAILURE.windowClosed}` });
    expect(await intents(id)).toHaveLength(2);
    expect(outside.contact in await states(id)).toBe(false);
  });

  it('a later campaign can be moved and cancelled by its own workspace only, and a cancelled one sends nothing; the past is refused', async () => {
    const { audience } = await people([1]);
    expect((await create({ audience, text: 'Hi', scheduledAt: inHours(-1) })).status).toBe(400);
    const id = await made({ audience, content: { type: 'flow', id: await flow(SAY) }, scheduledAt: inHours(2) });
    const path = `/api/broadcasts/${id}/schedule`, to = inHours(3);
    expect((await call(MOVE, pair.b.users.owner, 'PATCH', path, { scheduledAt: to }, { id })).status).toBe(404);
    expect((await call(MOVE, owner, 'PATCH', path, { scheduledAt: to }, { id })).status).toBe(200);
    expect((await q('SELECT scheduled_at FROM broadcasts WHERE id=$1', [id]))[0].scheduled_at).toEqual(new Date(to));
    expect((await call(CANCEL, owner, 'DELETE', path, undefined, { id })).status).toBe(200);
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 second' WHERE id=$1", [id]);
    await again(id);
    expect(asked).toEqual([]);
    expect(await statusOf(id)).toBe('cancelled');
  });

  it('starts the flow once for each person, and says why for the others', async () => {
    const { audience, list: [fine, busy, paused, late, stopped] } = await people([1, 1, 1, 1, 1]);
    const target = await flow(ASK);
    const id = await made({ audience, content: { type: 'flow', id: target } });
    const running = await flow(ASK);
    await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status,current_node_key) VALUES($1,$2,$3,$4,$5,'active','ask')", [a, owner.userId, running, busy.contact, busy.chat]);
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [paused.chat]);
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=$1", [late.chat]);
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [stopped.contact]);
    await work(id);
    const expected = { [fine.contact]: 'sent', [busy.contact]: `failed: ${IG_FAILURE.flowBusy}`, [paused.contact]: `failed: ${IG_FAILURE.flowNotStarted}`,
      [late.contact]: `failed: ${IG_FAILURE.windowClosed}`, [stopped.contact]: `failed: ${IG_FAILURE.optedOut}` };
    expect(await states(id)).toEqual(expected);
    expect(asked.map((x) => x.to)).toEqual([fine.to]);
    expect(await q('SELECT contact_id::text AS c, status FROM flow_runs WHERE flow_id=$1', [target])).toEqual([{ c: fine.contact, status: 'active' }]);
    // "Retry failed" reaches the chat that is free now, and nobody a second time.
    await q("UPDATE flow_runs SET status='completed', ended_at=now() WHERE flow_id=$1", [running]);
    await again(id, 'failed'); await again(id);
    expect(await states(id)).toEqual({ ...expected, [busy.contact]: 'sent' });
    expect(asked.map((x) => x.to)).toEqual([fine.to, busy.to]);
  });

  it('a flow that began is never started again: after an error, a stopped worker, or "not sent" from staff', async () => {
    const { audience, list: [error, crashed] } = await people([1, 1]);
    const target = await flow(SAY);
    const id = await made({ audience, content: { type: 'flow', id: target } });
    const [{ row }] = await q('SELECT id::text AS row FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [id, crashed.contact]);
    const key = `${a}:${broadcastIntentKey(id, row, 'ig')}`;
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a, key]);
    meta = () => { throw new Error('socket hang up'); };
    await work(id);
    const first = await states(id);
    expect(first[error.contact]).toBe(`sent: ${IG_FLOW_NOTE.stopped}`);
    expect(first[crashed.contact]).toBe(`failed: ${UNCERTAIN_SEND_MESSAGE}`);
    meta = () => Response.json({ message_id: `mid.${randomUUID()}` });
    await again(id, 'failed');
    expect(asked.map((x) => x.to)).toEqual([error.to]);
    // Staff say it was not sent: no run exists, so this person gets it now, and only once.
    await q("UPDATE outbound_intents SET status='failed' WHERE idempotency_key=$1", [key]);
    await q('UPDATE broadcast_recipients SET outcome_uncertain_at=NULL WHERE id=$1', [row]);
    await again(id, 'failed');
    // Also when the log of the run was never written: the run itself says that it began.
    await q('DELETE FROM flow_run_events WHERE flow_run_id IN (SELECT id FROM flow_runs WHERE flow_id=$1)', [target]);
    await q("UPDATE outbound_intents SET status='failed', result=NULL WHERE idempotency_key=$1", [key]);
    await q("UPDATE broadcast_recipients SET status='failed' WHERE id=$1", [row]);
    await again(id, 'failed');
    expect(asked.map((x) => x.to)).toEqual([error.to, crashed.to]);
    expect((await q('SELECT count(*)::int AS n FROM flow_runs WHERE flow_id=$1', [target]))[0].n).toBe(2);
  });

  it('a flow that stops counts as sent for everybody, and a follow-up to who failed or did not get it reaches none of them', async () => {
    const { audience, list } = await people([1, 1]);
    const id = await made({ audience, content: { type: 'flow', id: await flow(SAY_TWICE) } });
    // The first message arrives; Instagram refuses the second.
    meta = () => (asked.at(-1)!.message.text === 'Second' ? Response.json({ error: { code: 100, message: 'refused' } }, { status: 400 }) : Response.json({ message_id: `mid.${randomUUID()}` }));
    await work(id);
    // The engine's own "our team will reply" follows; each step went out once.
    for (const person of list) expect(asked.filter((x) => x.to === person.to).map((x) => x.message.text)).toEqual(['First', 'Second', expect.any(String)]);
    expect(await states(id)).toEqual(Object.fromEntries(list.map((p) => [p.contact, `sent: ${IG_FLOW_NOTE.stopped}`])));
    expect(await statusOf(id)).toBe('sent');
    const reached = await followUp(id);
    for (const person of list) expect(reached.map((set) => set.has(person.contact))).toEqual([false, false]);
  });

  it('an unclear first message of a flow waits in Needs review, and deciding on it touches nobody else of the campaign', async () => {
    const { audience, list } = await people([1, 1, 1]);
    const id = await made({ audience, content: { type: 'flow', id: await flow(SAY) } });
    // The third is in another flow, so "Retry failed" would reach them.
    await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status,current_node_key) VALUES($1,$2,$3,$4,$5,'active','ask')", [a, owner.userId, await flow(ASK), list[2].contact, list[2].chat]);
    meta = () => { throw new Error('socket hang up'); };
    await work(id);
    const before = { [list[0].contact]: `sent: ${IG_FLOW_NOTE.stopped}`, [list[1].contact]: `sent: ${IG_FLOW_NOTE.stopped}`, [list[2].contact]: `failed: ${IG_FAILURE.flowBusy}` };
    expect(await states(id)).toEqual(before);
    const reached = await followUp(id);
    for (const person of list) expect(reached.map((set) => set.has(person.contact))).toEqual(person === list[2] ? [true, true] : [false, false]);
    const ctx = { accountId: a, userId: owner.userId, role: 'owner' as const };
    const open = async () => (await listNeedsReview(ctx, { kind: 'flow' })).items.filter((i) => list.some((p) => p.contact === i.contact?.id));
    const items = await open();
    expect(items.map((i) => [i.reason, i.can_send_again])).toEqual([['outcome_unknown', false], ['outcome_unknown', false]]);
    const jobs = async () => (await q("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='broadcast.dispatch'", [a]))[0].n;
    const count = await jobs();
    expect(await resolveNeedsReview(ctx, items[0].id, 'send_again')).toMatchObject({ requeued: false });
    expect(await jobs()).toBe(count);
    expect((await open()).map((i) => i.id)).toEqual([items[1].id]);
    await q("UPDATE flow_runs SET status='completed', ended_at=now() WHERE contact_id=$1", [list[2].contact]);
    await work(id);
    expect(asked).toHaveLength(2);
    expect(await states(id)).toEqual(before);
  });

  it('a flow that began before the worker stopped counts as sent, whatever happened to the person or the flow since', async () => {
    const { audience, list: [person, other] } = await people([1, 1]);
    const target = await flow(SAY);
    const id = await made({ audience, content: { type: 'flow', id: target } });
    const rows = await q('SELECT id::text AS id, contact_id::text AS c FROM broadcast_recipients WHERE broadcast_id=$1', [id]);
    const row = rows.find((r) => r.c === person.contact)!.id;
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')", [a, `${a}:${broadcastIntentKey(id, row, 'ig')}`]);
    await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status,current_node_key,start_key) VALUES($1,$2,$3,$4,$5,'active','say',$6)", [a, owner.userId, target, person.contact, person.chat, `campaign:${row}`]);
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [person.contact]);
    await q("UPDATE flows SET status='draft' WHERE id=$1", [target]);
    await work(id);
    expect(await states(id)).toEqual({ [person.contact]: `sent: ${IG_FLOW_NOTE.interrupted}`, [other.contact]: `failed: ${IG_FAILURE.flowGone}` });
    expect(await intents(id)).toEqual([{ status: 'accepted' }]);
    expect(asked).toEqual([]);
  });

  /** Two people of a campaign whose worker died: the send record (or flow run) exists, the person's line says nothing yet. */
  const crashed = async (kind: 'text' | 'card' | 'flow', records: [string, object | null][]) => {
    const { audience, list } = await people(records.map(() => 1));
    const target = kind === 'flow' ? await flow(SAY) : '';
    const id = await made({ audience, ...(kind === 'text' ? { text: 'Hi' } : { content: { type: kind === 'card' ? 'template' : 'flow', id: target || await template(CARDS) } }) });
    for (const [i, [status, result]] of records.entries()) {
      const [{ row }] = await q('SELECT id::text AS row FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [id, list[i].contact]);
      await q('INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,$3,$4)', [a, `${a}:${broadcastIntentKey(id, row, 'ig')}`, status, result && JSON.stringify(result)]);
      if (kind === 'flow') await q("INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,conversation_id,status,current_node_key,start_key) VALUES($1,$2,$3,$4,$5,'active','say',$6)", [a, owner.userId, target, list[i].contact, list[i].chat, `campaign:${row}`]);
    }
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    return { id, list };
  };
  const reachedOf = async (id: string, list: { contact: string }[]) => {
    const sets = await followUp(id);
    return list.map((p) => sets.map((set) => set.has(p.contact)));
  };

  it.each(['pending', 'failed'])('"Cancel remaining" after a worker died gives who may have got it their result (%s), and a follow-up reaches none of them', async (line) => {
    const begun = await crashed('flow', [['dispatching', null]]);
    const text = await crashed('text', [['accepted', { messageId: `mid.took.${line}` }], ['dispatching', null], ['failed', null]]);
    for (const { id } of [begun, text]) if (line === 'failed') await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [id]);
    // Also before anything ended: paused, nobody has noted the sends yet.
    expect(await pauseBroadcast(agent.context, text.id)).toBe(true);
    expect(await reachedOf(text.id, text.list)).toEqual([[false, false], [false, false], [line === 'failed', true]]);
    expect(await cancelRemainingBroadcast(agent.context, begun.id)).toEqual({ cancelled: 0, heldForReview: 0 });
    expect(await states(begun.id)).toEqual({ [begun.list[0].contact]: `sent: ${IG_FLOW_NOTE.interrupted}` });
    expect(await intents(begun.id)).toEqual([{ status: 'accepted' }]);
    expect(await cancelRemainingBroadcast(agent.context, text.id)).toEqual({ cancelled: line === 'failed' ? 0 : 1, heldForReview: 1 });
    expect(await states(text.id)).toEqual({ [text.list[0].contact]: 'sent', [text.list[1].contact]: `failed: ${UNCERTAIN_SEND_MESSAGE}`, [text.list[2].contact]: line === 'failed' ? 'failed: x' : 'cancelled' });
    expect(await q("SELECT whatsapp_message_id AS mid FROM broadcast_recipients WHERE broadcast_id=$1 AND status='sent'", [text.id])).toEqual([{ mid: `mid.took.${line}` }]);
    expect(await reachedOf(begun.id, begun.list)).toEqual([[false, false]]);
    expect(await reachedOf(text.id, text.list)).toEqual([[false, false], [false, false], [line === 'failed', true]]);
    expect(asked).toEqual([]);
  });

  it('"Cancel remaining" passes over a person whose result is being saved, so neither waits for the other', async () => {
    const { id, list } = await crashed('text', [['dispatching', null]]);
    const saving = await fixtureOwnerPool().connect();
    try {
      await saving.query('BEGIN');
      await saving.query('SELECT 1 FROM broadcast_recipients WHERE broadcast_id=$1 FOR UPDATE', [id]);
      expect(await cancelRemainingBroadcast(agent.context, id)).toEqual({ cancelled: 0, heldForReview: 1 });
      await saving.query("UPDATE broadcast_recipients SET status='sent' WHERE broadcast_id=$1", [id]);
      await saving.query('COMMIT');
    } finally { saving.release(); }
    expect(await states(id)).toEqual({ [list[0].contact]: 'sent' });
  });

  it('a campaign that ends by itself settles a "Retry failed" a worker died in', async () => {
    const { id, list } = await crashed('text', [['accepted', { messageId: 'mid.retry' }], ['dispatching', null]]);
    await q("UPDATE broadcast_recipients SET status='failed', error_message='x' WHERE broadcast_id=$1", [id]);
    await again(id);
    expect(await states(id)).toEqual({ [list[0].contact]: 'sent', [list[1].contact]: `failed: ${UNCERTAIN_SEND_MESSAGE}` });
    expect(await statusOf(id)).toBe('sent');
    expect(asked).toEqual([]);
  });

  it.each(['text', 'card'] as const)('a %s Meta took, or may have, before the worker died keeps that result when the 24 hours are over', async (kind) => {
    const { id, list } = await crashed(kind, [['accepted', { messageId: `mid.before.${kind}` }], ['dispatching', null], ['failed', null]]);
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id = ANY($1::uuid[])", [list.map((p) => p.chat)]);
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [list[1].contact]);
    await work(id);
    expect(await states(id)).toEqual({ [list[0].contact]: 'sent', [list[1].contact]: `failed: ${UNCERTAIN_SEND_MESSAGE}`, [list[2].contact]: `failed: ${IG_FAILURE.windowClosed}` });
    expect(await q("SELECT conversation_id::text AS chat, content_text AS t FROM messages WHERE message_id=$1", [`mid.before.${kind}`])).toEqual([{ chat: list[0].chat, t: kind === 'text' ? 'Hi' : 'Red saree' }]);
    expect(asked).toEqual([]);
    // They write again, so a follow-up could reach them: only the one who certainly got nothing is in it.
    await q('UPDATE contacts SET instagram_opted_out_at=NULL WHERE id=$1', [list[1].contact]);
    for (const p of list) await wrote(p.chat, 0);
    expect(await reachedOf(id, list)).toEqual([[false, false], [false, false], [true, true]]);
  });

  it('an unclear person is in neither audience and not in its size; for WhatsApp both stay as they were', async () => {
    const { id, list } = await crashed('text', [['unknown', null], ['failed', null]]);
    meta = () => Response.json({ error: { code: 100, message: 'refused' } }, { status: 400 });
    await work(id);
    expect(await states(id)).toEqual({ [list[0].contact]: `failed: ${UNCERTAIN_SEND_MESSAGE}`, [list[1].contact]: `failed: ${IG_FAILURE.rejected}` });
    const size = async (op: string) => {
      const filter = parseAudienceFilter({ conditions: [{ field: 'campaign', broadcastId: id, op }] });
      const { ids } = await withTenant(agent.context, async (tx) => ({ ids: (await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM contacts c WHERE ${compileAudienceFilter(a, filter)}`).map((r) => r.id) }));
      expect((await previewAudience(agent.context, { filter })).total).toBe(ids.length);
      const one = await Promise.all(list.map((p) => withTenant(agent.context, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts c WHERE c.id=${p.contact}::uuid AND ${compileAudienceFilter(a, filter, 'any', p.contact)}`)));
      expect(one.map((r) => r.length > 0)).toEqual(list.map((p) => ids.includes(p.contact)));
      return list.map((p) => ids.includes(p.contact));
    };
    expect([await size('failed'), await size('not_received')]).toEqual([[false, true], [false, true]]);
    await q("UPDATE broadcasts SET channel='whatsapp' WHERE id=$1", [id]);
    expect([await size('failed'), await size('not_received')]).toEqual([[true, true], [true, true]]);
  });

  it.each(['text', 'card', 'flow'])('who sends STOP while the campaign is going out gets nothing any more (%s)', async (kind) => {
    const { audience, list } = await people([1, 1]);
    const id = await made({ audience, ...(kind === 'text' ? { text: 'Hi' } : { content: kind === 'card' ? { type: 'template', id: await template(CARDS) } : { type: 'flow', id: await flow(SAY) } }) });
    meta = async () => {
      await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id = ANY($1::uuid[])', [list.filter((p) => p.to !== asked[0].to).map((p) => p.contact)]);
      return Response.json({ message_id: `mid.${randomUUID()}` });
    };
    await work(id);
    expect(asked).toHaveLength(1);
    expect(await states(id)).toEqual(Object.fromEntries(list.map((p) => [p.contact, p.to === asked[0].to ? 'sent' : `failed: ${IG_FAILURE.optedOut}`])));
  });

  it('a changed message after a lost answer makes no second campaign, and the answer says so', async () => {
    const { audience } = await people([1]);
    const clientRequestId = randomUUID();
    const first = await create({ audience, text: 'Hi', clientRequestId });
    expect(first.body).toEqual({ id: expect.any(String), recipients: 1 });
    const second = await create({ audience, text: 'Changed', scheduledAt: inHours(2), clientRequestId });
    expect(second).toEqual({ status: 202, body: { ...first.body, duplicate: true } });
    await work(first.body.id);
    expect(asked.map((x) => x.message)).toEqual([{ text: 'Hi' }]);
    expect((await q('SELECT count(*)::int AS n FROM broadcasts WHERE client_request_id=$1', [clientRequestId]))[0].n).toBe(1);
  });

  it('a flow switched off before the time sends nothing, and its own limit per person holds', async () => {
    vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true');
    const { audience, list: [person] } = await people([1]);
    const off = await flow(SAY), limited = await flow(SAY, { policy: { entry_limit: 'once_ever' } });
    const first = await made({ audience, content: { type: 'flow', id: off } });
    await q("UPDATE flows SET status='draft' WHERE id=$1", [off]);
    await work(first);
    expect(await states(first)).toEqual({ [person.contact]: `failed: ${IG_FAILURE.flowGone}` });
    expect(asked).toEqual([]);
    await work(await made({ audience, content: { type: 'flow', id: limited } }));
    const second = await made({ audience, content: { type: 'flow', id: limited } });
    await work(second);
    expect(await states(second)).toEqual({ [person.contact]: `failed: ${IG_FAILURE.flowHeld}` });
    expect(asked).toHaveLength(1);
  });

  it.each(['card', 'flow'])('a limited account holds up only its own people (%s)', async (kind) => {
    const slow = await people([1]), fine = await people([1], other);
    const audience = { type: 'tags', tagIds: [...slow.audience.tagIds, ...fine.audience.tagIds] };
    const content = kind === 'card' ? { type: 'template', id: await template(CARDS) } : { type: 'flow', id: await flow(SAY) };
    const id = await made({ audience, content });
    await q("UPDATE instagram_accounts SET sends_paused_until=now() + interval '10 minutes' WHERE id=$1", [shop.id]);
    await work(id);
    expect(asked.map((x) => x.to)).toEqual([fine.list[0].to]);
    expect(await states(id)).toEqual({ [slow.list[0].contact]: 'pending', [fine.list[0].contact]: 'sent' });
    await q('UPDATE instagram_accounts SET sends_paused_until=NULL WHERE id=$1', [shop.id]);
    await again(id);
    expect(asked.map((x) => x.to)).toEqual([fine.list[0].to, slow.list[0].to]);
    expect(await statusOf(id)).toBe('sent');
  });

  it('keeps what it sends out of the other workspace', async () => {
    const { audience } = await people([1]);
    const id = await made({ audience, content: { type: 'template', id: await template(CARDS) } });
    await handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.b.accountId, payload: { broadcastId: id, scope: 'pending' }, attempts: 1, max_attempts: 5, lease_token: randomUUID(), lane_key: null } as never).catch(() => undefined);
    expect(asked).toEqual([]);
    expect((await q('SELECT template_variables AS v FROM broadcasts WHERE id=$1', [id]))[0].v[INSTAGRAM_CONTENT_KEY]).toMatchObject({ kind: 'cards', payload: CARDS });
  });
});
