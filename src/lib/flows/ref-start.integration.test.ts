// A06 (100) on PostgreSQL: a ref link starts its flow for somebody who already has a chat. The notice goes through the real webhook
// job, the start through the worker's own handler. Meta's HTTP call (fetch) and webhook delivery are the only fakes.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

/** Runs once, right after the start job has read the chat (loading the account is the last thing it reads). */
const afterRead = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));
vi.mock('@/lib/channels/sender', async (load) => {
  const sender = await load<typeof import('@/lib/channels/sender')>();
  return { ...sender, loadInstagramTarget: async (...args: Parameters<typeof sender.loadInstagramTarget>) => {
    const target = await sender.loadInstagramTarget(...args), { run } = afterRead;
    afterRead.run = null;
    await run?.();
    return target;
  } };
});
const ai = vi.hoisted(() => ({ generateReply: vi.fn() }));
vi.mock('@/lib/ai/generate', async (load) => ({ ...(await load<typeof import('@/lib/ai/generate')>()), generateReply: ai.generateReply }));
vi.mock('@/lib/ai/config', async (load) => ({
  ...(await load<typeof import('@/lib/ai/config')>()),
  loadAiConfig: vi.fn(async () => ({ provider: 'openai', model: 'test-model', systemPrompt: null, autoReplyMaxPerConversation: 20 })),
}));
vi.mock('@/lib/ai/budget', async (load) => ({
  ...(await load<typeof import('@/lib/ai/budget')>()), reserveAi: vi.fn(async () => ({ id: 'test' })), settleAi: vi.fn(async () => {}), failAi: vi.fn(async () => {}), releaseAi: vi.fn(async () => {}),
}));

import { checkInstagramText, instagramAutomatedWindowOpen, loadInstagramTarget } from '@/lib/channels/sender';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { handleJob } from '@/lib/jobs/handlers';
import { runLockKey } from '@/lib/jobs/lanes';
import { JobHeldError, LaneBusyError, withLaneLock, type Job } from '@/lib/jobs/queue';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { igWindowValue } from './conditions/ig-profile';
import { systemSubject } from './conditions/system';

type Node = [key: string, type: string, config: Record<string, unknown>];
const say = (text: string, next = ''): Node[] => [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text, next_node_key: next }]];
const ask: Node[] = [['start', 'start', { next_node_key: 'ask' }],
  ['ask', 'send_buttons', { text: 'Which?', buttons: [{ reply_id: 'a', title: 'A', next_node_key: 'end' }] }], ['end', 'end', {}]];
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  APP_URL: 'https://app.example.test', INSTAGRAM_REF_RETURNING_ENABLED: 'true',
};
const MINUTE = 60_000, HOUR = 60 * MINUTE;

describe.skipIf(!fixtureDatabaseUrls())('Ref links for people who already have a chat (PostgreSQL)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: string, b: string, igA: string, igB: string;
  const seed = String(Date.now()).slice(-9);
  const igUserA = `81${seed}`, igUserB = `82${seed}`;
  let counter = 0;
  const receipts: string[] = [];
  /** Every text Meta was asked to send, and what Meta answers. */
  const sent: string[] = [];
  let meta: () => Response | Promise<Response>;
  const ok = () => new Response(JSON.stringify({ recipient_id: '1', message_id: `mid.${randomUUID()}` }), { status: 200 });
  const logged: unknown[][] = [];
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>, account = a) => withTenant({ accountId: account, role: 'owner' }, work, getWorkerPrisma());

  /** Each test has its own key, so flows of other tests never answer. */
  const key = () => `key-${seed}-${++counter}`;
  async function flow(ref: string | null, nodes: Node[] = say('Welcome back!'), o: { account?: string; status?: string; config?: object; policy?: object; extra?: boolean } = {}) {
    const account = o.account ?? a;
    const config = JSON.stringify({ refs: ref ? [ref] : [], ...o.config });
    const trigger = ref === null ? ['manual', '{}', '[]'] : o.extra ? ['keyword', '{"keywords":["zz-never"]}', `[{"trigger_type":"ig_ref","config":${config}}]`] : ['ig_ref', config, '[]'];
    const flowId = await id(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,extra_triggers,entry_node_id,channel_scope,fallback_policy)
      VALUES($1,$2,$3,'draft',$4,$5,$6,'start','instagram',$7)`, [account, (account === a ? pair.a : pair.b).users.owner.userId, `Flow ${++counter}`, ...trigger, o.policy ?? {}]);
    await q(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      SELECT account_id,id,1,trigger_type,trigger_config,extra_triggers,'start',fallback_policy,channel_scope,$2::jsonb,user_id FROM flows WHERE id=$1 RETURNING id)
      UPDATE flows SET status=$3,published_version_id=(SELECT id FROM v) WHERE id=$1`,
    [flowId, JSON.stringify(nodes.map(([node_key, node_type, config]) => ({ node_key, node_type, config }))), o.status ?? 'active']);
    return flowId;
  }

  interface Person { igsid: string; contact: string; conversation: string; identity: string; account: string }
  /** Somebody who wrote `hoursAgo` in a chat that was closed since. */
  async function person(o: { hoursAgo?: number; account?: string } = {}): Promise<Person> {
    const account = o.account ?? a, mine = account === a, author = (mine ? pair.a : pair.b).users.owner.userId, igsid = `7${seed}${String(++counter).padStart(4, '0')}`;
    const contact = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha')", [account, author]);
    const identity = await id("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id,username) VALUES($1,$2,'instagram',$3,$4,'asha')",
      [account, contact, mine ? igA : igB, igsid]);
    const conversation = await id("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)", [account, author, contact, mine ? igA : igB]);
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,now() - make_interval(hours => $4))`,
      [account, conversation, `in.${randomUUID()}`, o.hoursAgo ?? 72]);
    await q("UPDATE conversations SET status='closed',unread_count=0 WHERE id=$1", [conversation]);
    return { igsid, contact, conversation, identity, account };
  }

  /** A delivery that is stored and waits for a worker; processed() is that worker. */
  const received = async (event: Record<string, unknown>, igUser = igUserA) => {
    const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now() + ++counter, messaging: [{ recipient: { id: igUser }, ...event }] }] };
    const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
    receipts.push(receiptId);
    return receiptId;
  };
  const processed = async (receiptId: string) => {
    await processInstagramWebhookJob({ receiptId });
    await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`igwebhook:${receiptId}`]);
  };
  const deliver = async (event: Record<string, unknown>, igUser?: string) => processed(await received(event, igUser));
  /** The notice Meta sends for a tap; `at` as it stands in the notice. */
  const tap = (who: { igsid: string }, ref: string, o: { at?: unknown; referral?: object; igUser?: string } = {}) => deliver({ sender: { id: who.igsid },
    ...('at' in o ? { timestamp: o.at } : { timestamp: Date.now() - 1_000 }), referral: { ref, source: 'SHORTLINKS', type: 'OPEN_THREAD', ...o.referral } }, o.igUser);

  type Row = Job & { dedupe_key: string; payload: { ref: string; at: number } };
  const jobs = (who: Person): Promise<Row[]> => q("SELECT * FROM jobs WHERE type='flow.ref_start' AND payload->>'identityId'=$1 ORDER BY created_at,id", [who.identity]) as Promise<Row[]>;
  /** Runs the person's starts (or only the newest) through the worker's handler and gives their outcomes. */
  async function work(who: Person, newest = false): Promise<string[]> {
    const from = logged.length;
    for (const job of (await jobs(who)).slice(newest ? -1 : 0)) await handleJob({ ...job, attempts: 1, lease_token: randomUUID() });
    return logged.slice(from).filter(([text]) => text === '[ref start] done').map(([, facts]) => (facts as { outcome: string }).outcome);
  }
  /** A message of the person, handled by the worker up to the end. */
  async function writes(who: Person, text: string, at = Date.now()): Promise<void> {
    const mid = `mid.${randomUUID()}`;
    await deliver({ sender: { id: who.igsid }, timestamp: at, message: { mid, text } });
    await handled(mid);
  }
  async function handled(mid: string): Promise<void> {
    const [job] = await q("SELECT * FROM jobs WHERE type='inbound.actions' AND payload->>'metaMessageId'=$1", [mid]);
    await handleJob({ ...job, attempts: 1, lease_token: randomUUID() } as Job);
    await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
  }
  const events = (runId: string) => q('SELECT event_type,node_key,payload FROM flow_run_events WHERE flow_run_id=$1 ORDER BY created_at', [runId]);
  const runs = (who: Person) => q('SELECT id::text AS id,flow_id::text AS flow_id,status,end_reason,vars FROM flow_runs WHERE conversation_id=$1 ORDER BY started_at', [who.conversation]);
  const chat = async (who: Person) => (await q('SELECT status,unread_count,bot_paused,resolved_at FROM conversations WHERE id=$1', [who.conversation]))[0];
  /** Moves a run and the tap that started it into the past. */
  const earlier = (who: Person, seconds: number) => q("UPDATE flow_runs SET started_at=started_at - make_interval(secs => $2) WHERE conversation_id=$1", [who.conversation, seconds]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'ref-start' });
    a = pair.a.accountId;
    b = pair.b.accountId;
    const add = (account: string, user: string, igUser: string) => id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,$3,$4,$5,$6)`, [account, igUser, `shop${igUser.slice(0, 2)}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], user]);
    igA = await add(a, pair.a.users.owner.userId, igUserA);
    igB = await add(b, pair.b.users.owner.userId, igUserB);
  }, 120_000);
  beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    sent.length = 0;
    logged.length = 0;
    afterRead.run = null;
    meta = ok;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { message?: { text?: string } };
      if (body.message) { sent.push(body.message.text ?? ''); return meta(); }
      return new Response('{}', { status: 200 });
    }));
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (receipts.length) {
      await q("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId'=ANY($1::text[])", [receipts]);
      await q('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
    }
    if (pair) await cleanupTenants([a, b]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('starts the flow once, although the last message is three days old, and the tap leaves the inbox as it was', async () => {
    const ref = key(), target = await flow(ref), who = await person();
    const before = await chat(who), at = Date.now() - 2_000;
    await tap(who, ref, { at });
    await tap(who, ref, { at });
    const [job, second] = await jobs(who);
    expect(second).toBeUndefined();
    expect(job).toMatchObject({ tenant_id: a, dedupe_key: `flow-ref:${igA}:${who.identity}:${at}`, lane_key: `conversation:${who.conversation}` });
    expect(runLockKey(job)).toBe(`conversation:${who.conversation}`);
    expect((await q('SELECT last_ref FROM contact_channel_identities WHERE id=$1', [who.identity]))[0].last_ref).toBe(ref);

    expect(await work(who)).toEqual(['started']);
    expect(sent).toEqual(['Welcome back!']);
    expect(await runs(who)).toMatchObject([{ flow_id: target, status: 'completed', vars: { ig_ref: ref } }]);
    // No message of the customer, no unread mark, no waiting chat, nothing for the bots or the team to handle.
    expect(await chat(who)).toEqual(before);
    expect(before).toMatchObject({ status: 'closed', unread_count: 0 });
    expect((await q("SELECT sender_type FROM messages WHERE conversation_id=$1 AND created_at > now() - interval '1 hour'", [who.conversation]))).toEqual([{ sender_type: 'bot' }]);
    expect(await q("SELECT type FROM jobs WHERE type<>'flow.ref_start' AND payload->>'conversationId'=$1", [who.conversation])).toEqual([]);

    // The job runs again, also when it is much later: it finds the run it started.
    expect(await work(who)).toEqual(['already_started']);
    await earlier(who, 3_600);
    expect(await work(who)).toEqual(['already_started']);
    expect(sent).toHaveLength(1);
    // Neither the link nor anything about the person is in the log.
    expect(JSON.stringify(logged)).not.toContain(ref);
    expect(JSON.stringify(logged)).not.toContain(who.igsid);
  });

  it('off, the notice only saves the key, and a start that waits ends', async () => {
    const ref = key(), who = await person();
    await flow(ref);
    vi.stubEnv('INSTAGRAM_REF_RETURNING_ENABLED', 'TRUE');
    await tap(who, ref);
    expect(await jobs(who)).toEqual([]);
    expect((await q('SELECT last_ref FROM contact_channel_identities WHERE id=$1', [who.identity]))[0].last_ref).toBe(ref);
    vi.stubEnv('INSTAGRAM_REF_RETURNING_ENABLED', 'true');
    await tap(who, ref);
    vi.stubEnv('INSTAGRAM_REF_RETURNING_ENABLED', '');
    expect(await work(who)).toEqual(['switched_off']);
    expect(await runs(who)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('two workers with the same job start one flow', async () => {
    const ref = key(), who = await person();
    await flow(ref);
    await tap(who, ref);
    const [job] = await jobs(who);
    const run = () => withLaneLock(runLockKey(job), () => handleJob({ ...job, attempts: 1, lease_token: randomUUID() }));
    const results = await Promise.allSettled([run(), run()]);
    // The second one waits for its turn or finds the run.
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(LaneBusyError);
    await run();
    expect(await runs(who)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('a worker that died after the start began does not start or send again', async () => {
    const ref = key(), target = await flow(ref, ask), who = await person();
    await tap(who, ref);
    const [job] = await jobs(who);
    const run = await id(`INSERT INTO flow_runs(flow_id,account_id,user_id,contact_id,conversation_id,status,current_node_key,vars) VALUES($1,$2,$3,$4,$5,'active','start','{}')`,
      [target, a, pair.a.users.owner.userId, who.contact, who.conversation]);
    // It died before the start event, and then after it.
    expect(await work(who)).toEqual(['flow_running']);
    await q("INSERT INTO flow_run_events(account_id,flow_run_id,event_type,payload) VALUES($1,$2,'started',$3)", [a, run, { meta_message_id: job.dedupe_key }]);
    expect(await work(who)).toEqual(['already_started']);
    await q("UPDATE flow_runs SET status='completed',ended_at=now() WHERE id=$1", [run]);
    expect(await work(who)).toEqual(['already_started']);
    expect(sent).toEqual([]);
    expect(await runs(who)).toHaveLength(1);
  });

  it('an unclear send waits in Needs review and is not repeated', async () => {
    const ref = key(), who = await person();
    await flow(ref);
    meta = () => { throw new TypeError('socket hang up'); };
    await tap(who, ref);
    await work(who);
    expect(sent).toEqual(['Welcome back!']);
    const [run] = await runs(who);
    expect(run.status).toBe('failed');
    expect(await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [a, `%:flow:${run.id}:%`])).toEqual([{ status: 'unknown' }]);
    meta = ok;
    expect(await work(who)).toEqual(['already_started']);
    expect(sent).toHaveLength(1);
  });

  it('counts only a time that is in the notice, not ahead of ours, and at most 30 minutes ago', async () => {
    const ref = key();
    await flow(ref);
    for (const at of [undefined, null, 'soon', Date.now() + 40_000, Date.now() + HOUR, Math.floor(Date.now() / 1000)]) {
      const who = await person();
      await tap(who, ref, { at });
      expect(await jobs(who), String(at)).toEqual([]);
      // As before: the key is saved.
      expect((await q('SELECT last_ref FROM contact_channel_identities WHERE id=$1', [who.identity]))[0].last_ref).toBe(ref);
    }
    const late = await person(), soon = await person();
    await tap(late, ref, { at: Date.now() - 31 * MINUTE });
    expect(await work(late)).toEqual(['too_old']);
    await tap(soon, ref, { at: String(Date.now() - 29 * MINUTE) });
    expect(await work(soon)).toEqual(['started']);
    // A job that waited too long, and one whose time was changed to come.
    const waited = await person();
    await tap(waited, ref);
    await q("UPDATE jobs SET payload=jsonb_set(payload,'{at}',to_jsonb($2::bigint)) WHERE payload->>'identityId'=$1", [waited.identity, Date.now() + 5 * MINUTE]);
    expect(await work(waited)).toEqual(['too_old']);
    expect(sent).toHaveLength(1);
  });

  it('takes a time a few seconds ahead of our clock as now, and the 24 hours are not longer for it', async () => {
    const ref = key(), who = await person(), at = Date.now() + 8_000;
    await flow(ref, ask);
    await tap(who, ref, { at });
    await tap(who, ref, { at });
    expect(await jobs(who)).toHaveLength(1);
    expect(await work(who)).toEqual(['started']);
    const [run] = await runs(who);
    const target = await worker((tx) => loadInstagramTarget(tx, a, who.conversation, run.id));
    const [{ created_at: startedAt }] = await q("SELECT created_at FROM flow_run_events WHERE flow_run_id=$1 AND event_type='started'", [run.id]);
    expect(target.lastCustomerAt!.getTime()).toBe(Math.min(at, new Date(startedAt as string).getTime()));
    expect(target.lastCustomerAt!.getTime()).toBeLessThan(at);
  });

  it('says by a fixed code why a notice of a link queued nothing', async () => {
    const ref = key(), who = await person();
    await tap(who, ref, { at: null });
    await tap(who, ref, { referral: { source: 'SHORT_URL' } });
    await tap(who, '%%%');
    await tap({ igsid: `6${seed}0002` }, ref);
    const at = Date.now() - 1_000;
    await tap(who, ref, { at });
    await tap(who, ref, { at });
    await tap(who, ref, { referral: { source: 'ADS', ad_id: '120000001' } });
    expect(logged.filter(([text]) => text === '[ref start] not queued').map(([, facts]) => facts))
      .toEqual(['no_time', 'other_source', 'no_key', 'no_chat', 'repeated'].map((reason) => ({ reason })));
    expect(JSON.stringify(logged)).not.toContain(who.igsid);
    expect(JSON.stringify(logged)).not.toContain(ref);
  });

  it('a notice of an ad, of an unknown kind or of a stranger starts nothing', async () => {
    const ref = key(), who = await person(), stranger = { igsid: `6${seed}0001` };
    await flow(ref);
    for (const referral of [{ source: 'ADS', ad_id: '120000001' }, { source: 'ADS' }, { ad_id: '120000001' }, { source: undefined }, { source: 'CUSTOMER_CHAT_PLUGIN' }]) await tap(who, ref, { referral });
    expect(await jobs(who)).toEqual([]);
    await tap(stranger, ref);
    expect(await q('SELECT 1 FROM contact_channel_identities WHERE external_id=$1', [stranger.igsid])).toEqual([]);
    // Known, but without a chat: a notice that arrives before the first message.
    await q('DELETE FROM conversations WHERE id=$1', [who.conversation]);
    await tap(who, ref);
    expect(await jobs(who)).toEqual([]);
    expect(sent).toEqual([]);
  });

  describe('checks everything again when the job runs', () => {
    const cases: [string, string, (who: Person) => Promise<unknown>][] = [
      ['the bot is paused', 'bot_paused', async (who) => { await q("UPDATE conversations SET bot_paused=true,bot_paused_until=NULL WHERE id=$1", [who.conversation]); }],
      ['the contact is blocked', 'contact_blocked', (who) => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [who.contact])],
      ['the contact opted out on Instagram', 'contact_opted_out', (who) => q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [who.contact])],
      ['the contact opted out everywhere', 'contact_opted_out', (who) => q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [who.contact])],
      ['a STOP failed and waits in Needs review', 'contact_opted_out', (who) => q(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status) VALUES('inbound.actions',$1,$2,$3,'failed')`,
        [a, { conversationId: who.conversation, contentText: 'Stop!' }, `test:${randomUUID()}`])],
      ['the chat is in Spam', 'chat_in_spam', async (who) => {
        vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
        await q('UPDATE conversations SET spam_at=now() WHERE id=$1', [who.conversation]);
      }],
      ['the chat is being cleared', 'chat_cleared', (who) => q(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('inbox.chat_delete',$1,$2,$3)`,
        [a, { conversationId: who.conversation, action: 'clear' }, `test:${randomUUID()}`])],
      ['the chat is gone', 'unknown_person', (who) => q('DELETE FROM conversations WHERE id=$1', [who.conversation])],
      ['a flow runs in the chat', 'flow_running', async (who) => q(`INSERT INTO flow_runs(flow_id,account_id,user_id,contact_id,conversation_id,status,current_node_key,vars) VALUES($1,$2,$3,$4,$5,'active','start','{}')`,
        [await flow(null, ask), a, pair.a.users.owner.userId, who.contact, who.conversation])],
    ];
    it.each(cases)('%s', async (_name, outcome, change) => {
      const ref = key(), target = await flow(ref), who = await person();
      await tap(who, ref);
      await change(who);
      expect(await work(who)).toEqual([outcome]);
      expect((await runs(who)).filter((run) => run.flow_id === target)).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('an old Spam mark counts for nothing while spam protection is off', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      await q('UPDATE conversations SET spam_at=now() WHERE id=$1', [who.conversation]);
      await tap(who, ref);
      expect(await work(who)).toEqual(['started']);
    });

    it('a failed STOP counts until a START sent after it was recorded', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      await writes(who, 'STOP');
      await q("UPDATE jobs SET status='failed' WHERE type='inbound.actions' AND payload->>'conversationId'=$1", [who.conversation]);
      // Opted in by hand, so only the failed job speaks: in doubt the customer is opted out.
      await q('UPDATE contacts SET instagram_opted_out_at=NULL,opted_out_at=NULL WHERE id=$1', [who.contact]);
      await tap(who, ref);
      expect(await work(who)).toEqual(['contact_opted_out']);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await writes(who, 'START');
      expect(await q("SELECT 1 FROM inbound_action_steps s JOIN messages m ON m.id=s.message_id WHERE m.conversation_id=$1 AND s.stage='consent_opt_in' AND s.status='completed'", [who.conversation])).toHaveLength(1);
      sent.length = 0;
      expect(await work(who)).toEqual(['started']);
      expect(sent).toEqual(['Welcome back!']);
    });

    it('waits for a message in a delivery that is not stored yet, of this person only and never longer than 30 minutes', async () => {
      const ref = key(), who = await person(), other = await person();
      await flow(ref);
      const receiptId = await received({ sender: { id: who.igsid }, timestamp: Date.now() - 3_000, message: { mid: `mid.${randomUUID()}`, text: 'STOP' } });
      for (const one of [who, other]) await tap(one, ref);
      await expect(work(who)).rejects.toBeInstanceOf(JobHeldError);
      expect(await work(other)).toEqual(['started']);
      // Also while that delivery fails and waits for its next attempt.
      await q("UPDATE jobs SET attempts=3,run_at=now()+interval '10 minutes' WHERE dedupe_key=$1", [`igwebhook:${receiptId}`]);
      await expect(work(who)).rejects.toBeInstanceOf(JobHeldError);
      await q("UPDATE jobs SET payload=jsonb_set(payload,'{at}',to_jsonb($2::bigint)) WHERE type='flow.ref_start' AND payload->>'identityId'=$1", [who.identity, Date.now() - 31 * MINUTE]);
      expect(await work(who)).toEqual(['too_old']);
      await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`igwebhook:${receiptId}`]);
      expect(await runs(who)).toEqual([]);
    });

    it.each([['stored', false], ['stored and handled', true]])('a STOP whose delivery is %s between the two questions still wins', async (_name, all) => {
      const ref = key(), who = await person(), mid = `mid.${randomUUID()}`;
      await flow(ref);
      const receiptId = await received({ sender: { id: who.igsid }, timestamp: Date.now() - 3_000, message: { mid, text: 'STOP' } });
      await tap(who, ref);
      afterRead.run = async () => {
        await processed(receiptId);
        if (all) await handled(mid);
        sent.length = 0;
      };
      if (all) expect(await work(who)).toEqual(['contact_opted_out']);
      else await expect(work(who)).rejects.toBeInstanceOf(JobHeldError);
      expect(afterRead.run).toBeNull();
      expect(sent).toEqual([]);
      expect(await runs(who)).toEqual([]);
    });

    it('the plan, the workspace and the account', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      await tap(who, ref);
      await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"instagram":false}','{}','test','test@example.invalid')`, [a]);
      expect(await work(who)).toEqual(['plan']);
      await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a]);
      await q('UPDATE accounts SET is_demo=true WHERE id=$1', [a]);
      expect(await work(who)).toEqual(['workspace_suspended']);
      await q('UPDATE accounts SET is_demo=false WHERE id=$1', [a]);
      await q("UPDATE instagram_accounts SET status='token_invalid' WHERE id=$1", [igA]);
      expect(await work(who)).toEqual(['not_connected']);
      await q("UPDATE instagram_accounts SET status='active' WHERE id=$1", [igA]);
      expect(sent).toEqual([]);
      expect(await work(who)).toEqual(['started']);
    });

    it('a rule that ignores the sender keeps their closed chat closed', async () => {
      vi.stubEnv('INBOX_RULES_ENABLED', 'true');
      const ref = key(), who = await person(), other = await person();
      await flow(ref);
      const tag = await id("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)", [a, pair.a.users.owner.userId, `No bots ${++counter}`]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a, who.contact, tag]);
      const rule = await id("INSERT INTO inbox_rules(account_id,name,enabled,conditions,result) VALUES($1,'Ignore',true,$2,'ignore')", [a, { tags_any: [tag] }]);
      for (const one of [who, other]) await tap(one, ref);
      expect(await work(who)).toEqual(['ignored']);
      expect(await work(other)).toEqual(['started']);
      await q('DELETE FROM inbox_rules WHERE id=$1', [rule]);
      expect(sent).toHaveLength(1);
    });

    it('waits for a message that is still being handled, because it may be a STOP', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      const mid = `mid.${randomUUID()}`;
      await deliver({ sender: { id: who.igsid }, timestamp: Date.now() - 2_000, message: { mid, text: 'STOP' } });
      await tap(who, ref);
      await expect(work(who)).rejects.toBeInstanceOf(JobHeldError);
      expect(await runs(who)).toEqual([]);
      const [stop] = await q("SELECT * FROM jobs WHERE type='inbound.actions' AND payload->>'conversationId'=$1", [who.conversation]);
      await handleJob({ ...stop, attempts: 1, lease_token: randomUUID() } as Job);
      await q("UPDATE jobs SET status='done' WHERE id=$1", [stop.id]);
      sent.length = 0;
      expect(await work(who)).toEqual(['contact_opted_out']);
      expect(sent).toEqual([]);
    });
  });

  describe('which flow', () => {
    it('only a live one that listens for this key on this account, in the own order', async () => {
      vi.stubEnv('FLOW_MANAGE_TOOLS_ENABLED', 'true');
      const ref = key();
      for (const status of ['draft', 'archived']) await flow(ref, say(status), { status });
      await flow(ref, say('other account'), { config: { instagram_account_id: randomUUID() } });
      await flow(key(), say('other key'));
      const oldest = await flow(ref, say('oldest')), further = await flow(ref, say('further trigger'), { extra: true });
      const first = await person();
      await tap(first, ref.toUpperCase());
      expect(await work(first)).toEqual(['started']);
      await q('INSERT INTO automation_settings(account_id,flow_order) VALUES($1,$2) ON CONFLICT(account_id) DO UPDATE SET flow_order=EXCLUDED.flow_order', [a, [further, oldest]]);
      const second = await person(), nobody = await person();
      await tap(second, ref);
      expect(await work(second)).toEqual(['started']);
      await q("UPDATE automation_settings SET flow_order='{}' WHERE account_id=$1", [a]);
      expect(sent).toEqual(['oldest', 'further trigger']);
      await tap(nobody, key());
      expect(await work(nobody)).toEqual(['no_flow']);
      expect(await runs(nobody)).toEqual([]);
    });

    it('passes over one its entry limit holds back', async () => {
      vi.stubEnv('FLOW_ENTRY_LIMIT_ENABLED', 'true');
      const ref = key(), limited = await flow(ref, say('once'), { policy: { entry_limit: 'once_ever' } }), who = await person();
      await tap(who, ref);
      expect(await work(who)).toEqual(['started']);
      await earlier(who, 120);
      await tap(who, ref);
      expect(await work(who, true)).toEqual(['held']);
      await flow(ref, say('next'));
      await tap(who, ref);
      expect(await work(who, true)).toEqual(['started']);
      expect(sent).toEqual(['once', 'next']);
      expect((await runs(who)).filter((run) => run.flow_id === limited)).toHaveLength(1);
    });

    it('two taps in a minute start it once, a later tap starts it again', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      await tap(who, ref, { at: Date.now() - 9_000 });
      await tap(who, ref, { at: Date.now() - 1_000 });
      expect(await jobs(who)).toHaveLength(2);
      expect(await work(who)).toEqual(['started', 'just_started']);
      await earlier(who, 120);
      await tap(who, ref);
      expect(await work(who, true)).toEqual(['started']);
      expect(sent).toHaveLength(2);
    });

    it('counts the minute from the tap: neither a second tap that had to wait nor a late one repeats a flow', async () => {
      const ref = key(), who = await person();
      await flow(ref);
      await tap(who, ref, { at: Date.now() - 95_000 });
      expect(await work(who)).toEqual(['started']);
      // It started 80 seconds ago; the next tap came 10 seconds before that and its job runs only now.
      await earlier(who, 80);
      await tap(who, ref, { at: Date.now() - 90_000 });
      expect(await work(who, true)).toEqual(['just_started']);
      expect(sent).toHaveLength(1);
    });

    it('the data of the link fills its variable only while that switch is on, and never reaches the log', async () => {
      const ref = key(), who = await person(), bad = await person();
      await flow(ref);
      await tap(who, `${ref}=partner42`);
      expect(await work(who)).toEqual(['no_flow']);
      vi.stubEnv('INSTAGRAM_REF_EXTRAS_ENABLED', 'true');
      expect(await work(who)).toEqual(['started']);
      expect((await runs(who))[0].vars).toMatchObject({ ig_ref: ref, ig_ref_data: 'partner42' });
      // Characters nobody may use: the key still starts the flow, the data is stored nowhere.
      await tap(bad, `${ref}=<b>x</b>`);
      expect((await jobs(bad))[0].payload.ref).toBe(`${ref}=`);
      expect(await work(bad)).toEqual(['started']);
      expect((await runs(bad))[0].vars).not.toHaveProperty('ig_ref_data');
      expect(JSON.stringify(logged)).not.toContain('partner42');
    });

    it('never crosses workspaces', async () => {
      const ref = key(), mine = await flow(ref, say('A')), theirs = await flow(ref, say('B'), { account: b });
      const who = await person({ account: b }), here = await person();
      // B's person taps the link of B's account; the account of the notice decides, not the person.
      await tap(who, ref, { igUser: igUserB });
      await tap({ igsid: who.igsid }, ref);
      const [job, more] = await jobs(who);
      expect(more).toBeUndefined();
      expect(job.tenant_id).toBe(b);
      // The same payload under A finds nobody.
      await handleJob({ ...job, tenant_id: a, attempts: 1, lease_token: randomUUID() });
      expect(logged.at(-1)).toEqual(['[ref start] done', { identityId: who.identity, outcome: 'unknown_person' }]);
      expect(await work(who)).toEqual(['started']);
      await tap(here, ref);
      expect(await work(here)).toEqual(['started']);
      expect(sent).toEqual(['B', 'A']);
      expect((await runs(who)).map((run) => run.flow_id)).toEqual([theirs]);
      expect((await runs(here)).map((run) => run.flow_id)).toEqual([mine]);
    });
  });

  describe('the 24 hours', () => {
    const open = (who: Person, runId?: string, now = new Date()) => worker((tx) => instagramAutomatedWindowOpen(tx, a, who.conversation, now, runId));
    const subject = (who: Person, runId?: string) => systemSubject({ id: runId, account_id: a, contact_id: who.contact, conversation_id: who.conversation }, 'window_open_until', 'instagram');

    it('are open for the run the tap started and for nobody else, until 24 hours after the tap', async () => {
      vi.stubEnv('INSTAGRAM_CTD_WINDOW_ENABLED', 'true');
      vi.stubEnv('INSTAGRAM_HUMAN_AGENT_ENABLED', 'true');
      const ref = key(), who = await person({ hoursAgo: 8 * 24 }), at = Date.now() - 5_000;
      await flow(ref, ask);
      await tap(who, ref, { at });
      expect(await work(who)).toEqual(['started']);
      const [run] = await runs(who);
      expect(run.status).toBe('active');
      expect(await open(who, run.id)).toBe(true);
      expect(await open(who, run.id, new Date(at + 24 * HOUR - 1_000))).toBe(true);
      expect(await open(who, run.id, new Date(at + 24 * HOUR))).toBe(false);
      expect([await subject(who, run.id), await subject(who)]).toEqual([new Date(at + 24 * HOUR).toISOString().slice(0, 10), undefined]);
      expect([await igWindowValue(a, who.conversation, new Date(), run.id), await igWindowValue(a, who.conversation)]).toEqual(['true', 'false']);
      // Rules, sequences and conditions elsewhere; then staff, campaigns, AI, reminders and the rest, who all load the target without a run.
      expect(await open(who)).toBe(false);
      const target = await worker((tx) => loadInstagramTarget(tx, a, who.conversation));
      for (const sender of ['staff', 'automated'] as const)
        expect(() => checkInstagramText(target, 'hello', { sender, now: new Date() })).toThrow(expect.objectContaining({ code: 'instagram_window_closed' }));
      // No staff tag on the run's own sends, whatever the switches say.
      const own = await worker((tx) => loadInstagramTarget(tx, a, who.conversation, run.id));
      expect(own.lastCustomerAt).toEqual(new Date(at));
      expect(checkInstagramText(own, 'hello', { sender: 'automated', now: new Date() })).toEqual({ humanAgentTag: false });
      // Another run in the chat, one that pretends by a variable, and the same run once the switch is off.
      const other = await id(`INSERT INTO flow_runs(flow_id,account_id,user_id,contact_id,conversation_id,status,current_node_key,vars) VALUES($1,$2,$3,$4,$5,'completed','start',$6)`,
        [run.flow_id, a, pair.a.users.owner.userId, who.contact, who.conversation, { meta_message_id: `flow-ref:${igA}:${who.identity}:${at}` }]);
      expect(await open(who, other)).toBe(false);
      vi.stubEnv('INSTAGRAM_REF_RETURNING_ENABLED', '');
      expect(await open(who, run.id)).toBe(false);
    });

    it('a later message counts more than the tap', async () => {
      const ref = key(), who = await person(), at = Date.now() - 20_000;
      await flow(ref, ask);
      await tap(who, ref, { at });
      await work(who);
      const [run] = await runs(who);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hello',$3,$4)",
        [a, who.conversation, `in.${randomUUID()}`, new Date(at + 10_000)]);
      expect((await worker((tx) => loadInstagramTarget(tx, a, who.conversation, run.id))).lastCustomerAt).toEqual(new Date(at + 10_000));
    });

    it('go on in a flow the first one hands the chat to', async () => {
      const ref = key(), who = await person();
      const last = await flow(null, say('from the third flow'));
      const second = await flow(null, [['start', 'start', { next_node_key: 'go' }], ['go', 'connect_flow', { flow_id: last }]]);
      await flow(ref, [['start', 'start', { next_node_key: 'act' }], ['act', 'actions', { actions: [{ type: 'start_flow', flow_id: second }], next_node_key: '' }]]);
      await tap(who, ref);
      await work(who);
      expect(sent).toEqual(['from the third flow']);
      expect((await runs(who)).map((run) => run.status)).toEqual(['completed', 'completed', 'completed']);
    });

    it('count in both checks for a failed send', async () => {
      vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
      const refused = () => new Response(JSON.stringify({ error: { message: 'x', code: 100 } }), { status: 400 });
      // The Failed path of the step: taken for the refusal, not for a closed window, and its backup goes out.
      const withPath = key(), one = await person();
      await flow(withPath, [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'first', next_node_key: '', failure_next: 'backup' }], ['backup', 'send_message', { text: 'backup', next_node_key: '' }]]);
      meta = () => (sent.length === 1 ? refused() : ok());
      await tap(one, withPath);
      expect(await work(one)).toEqual(['started']);
      expect(sent).toEqual(['first', 'backup']);
      expect((await runs(one))[0].vars).toMatchObject({ last_error_code: 'meta_100' });
      // Without one the run fails: the customer gets the holding message and the chat goes to the team.
      const without = key(), two = await person();
      await flow(without, say('first'));
      sent.length = 0;
      await tap(two, without);
      await work(two);
      expect((await runs(two))[0].status).toBe('failed');
      expect(sent).toHaveLength(2);
      expect(await chat(two)).toMatchObject({ status: 'pending', bot_paused: true });
    });

    describe('when Meta says they are closed', () => {
      const closed = () => new Response(JSON.stringify({ error: { message: 'x', code: 10, error_subcode: 2534022 } }), { status: 400 });

      it.each([72, 2])('ends the run with an alert only, last message %i hours ago', async (hoursAgo) => {
        const ref = key(), target = await flow(ref), who = await person({ hoursAgo }), before = await chat(who);
        meta = closed;
        await tap(who, ref);
        await work(who);
        const [run] = await runs(who);
        expect(run).toMatchObject({ status: 'failed', end_reason: 'send_text_failed' });
        // No holding message, no hand-over, the bot stays on and the chat closed.
        expect(sent).toEqual(['Welcome back!']);
        expect(await chat(who)).toEqual(before);
        expect((await events(run.id)).map((event) => event.event_type)).not.toContain('handoff');
        expect(await q("SELECT DISTINCT body FROM notifications WHERE account_id=$1 AND type='flow_failed' AND link=$2", [a, `/flows/${target}/runs`]))
          .toEqual([{ body: expect.stringContaining('no chat was handed over') }]);
        expect(await worker((tx) => instagramAutomatedWindowOpen(tx, a, who.conversation, new Date(), run.id))).toBe(false);
        expect(await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [a, `%:flow:${run.id}:%`])).toEqual([{ status: 'failed' }]);
      });

      it('takes the Failed path as for a closed window, and its backup is not tried', async () => {
        vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
        const ref = key(), who = await person(), before = await chat(who);
        await flow(ref, [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'first', next_node_key: '', failure_next: 'backup' }], ['backup', 'send_message', { text: 'backup', next_node_key: '' }]]);
        meta = closed;
        await tap(who, ref);
        await work(who);
        expect(sent).toEqual(['first']);
        expect(await runs(who)).toMatchObject([{ status: 'cancelled', end_reason: 'window_closed', vars: { last_error_code: 'window_closed' } }]);
        expect(await chat(who)).toEqual(before);
      });

      it('hands over as always once the customer wrote after the tap', async () => {
        const ref = key(), who = await person();
        await flow(ref, [['start', 'start', { next_node_key: 'ask' }], ['ask', 'collect_input', { prompt_text: 'Your city?', var_key: 'city', next_node_key: 'say' }],
          ['say', 'send_message', { text: 'Thanks', next_node_key: '' }]]);
        await tap(who, ref);
        expect(await work(who)).toEqual(['started']);
        meta = closed;
        await writes(who, 'Pune');
        expect((await runs(who))[0].status).toBe('failed');
        expect(await chat(who)).toMatchObject({ status: 'pending', bot_paused: true });
      });
    });
  });

  describe('an AI step', () => {
    const step = { next_node_key: 'end', handoff_next: 'team', use_knowledge: false, timeout_minutes: 60, after_timeout: 'end' };
    const goals = { ...step, finish_next: 'end', goals: [{ type: 'capture_lead', fields: ['email'], on_refusal: 'continue' }] };
    const nodes = (config: Record<string, unknown>): Node[] => [['start', 'start', { next_node_key: 'ai' }], ['ai', 'ai_reply', config], ['team', 'handoff', {}], ['end', 'end', {}]];
    beforeEach(() => { ai.generateReply.mockReset().mockResolvedValue({ text: 'We open at nine.', usage: { inputTokens: 1, outputTokens: 1 } }); });

    it.each([['plain', 72, step], ['plain', 2, step], ['goal-driven', 72, goals], ['goal-driven', 2, goals]])(
      '%s, last message %i hours ago: waits, then answers the first message', async (_kind, hoursAgo, config) => {
        const ref = key(), who = await person({ hoursAgo }), before = await chat(who);
        await flow(ref, nodes(config));
        await tap(who, ref);
        expect(await work(who)).toEqual(['started']);
        const [run] = await runs(who);
        // The old message is not answered, nothing is paid for, and nobody is asked to take over.
        expect(ai.generateReply).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
        expect(run.status).toBe('active');
        expect(await chat(who)).toEqual(before);
        expect((await events(run.id)).at(-1)).toMatchObject({ event_type: 'ai_handoff', payload: { reason: 'no_message_yet', waiting: true } });
        expect(await q("SELECT 1 FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [run.id])).toHaveLength(1);

        await writes(who, 'When do you open?');
        expect(sent).toEqual(['We open at nine.']);
        expect(JSON.stringify(ai.generateReply.mock.calls.at(-1))).toContain('When do you open?');
      });

    it.each([['plain', step], ['goal-driven', goals]])('%s: answers a question from before the tap that is delivered while it waits', async (_kind, config) => {
      const ref = key(), who = await person(), at = Date.now() - 5_000;
      await flow(ref, nodes(config));
      await tap(who, ref, { at });
      await work(who);
      expect(sent).toEqual([]);
      await writes(who, 'Is it still in stock?', at - 3_000);
      expect(sent).toEqual(['We open at nine.']);
      expect(JSON.stringify(ai.generateReply.mock.calls.at(-1))).toContain('Is it still in stock?');
    });

    it('waits too when only a picture came since the tap, and answers at once after a question', async () => {
      const ref = key(), who = await person({ hoursAgo: 2 });
      await flow(ref, [['start', 'start', { next_node_key: 'ask' }], ['ask', 'collect_input', { prompt_text: 'What do you need?', var_key: 'need', next_node_key: 'ai' }],
        ...nodes(step).slice(1)]);
      await tap(who, ref);
      await work(who);
      expect(sent).toEqual(['What do you need?']);
      await writes(who, 'Your prices');
      expect(sent).toEqual(['What do you need?', 'We open at nine.']);

      const second = key(), other = await person({ hoursAgo: 2 });
      await flow(second, nodes(step));
      await tap(other, second);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,message_id,created_at) VALUES($1,$2,'customer','image',$3,now())", [a, other.conversation, `in.${randomUUID()}`]);
      await work(other);
      expect(ai.generateReply).toHaveBeenCalledTimes(1);
      expect((await runs(other))[0].status).toBe('active');
    });
  });
});
