// v2.3-b on a real PostgreSQL: the "Send SMS" step of a live flow, with a stand-in for Exotel behind safeFetch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { appOrigin } from '@/lib/auth/csrf';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { handleSmsSendJob } from '@/lib/sms/send';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { handleFlowTimer } from './engine';
import { ALL_CAPABILITIES } from './node-registry';
import { inspectReplayable, replayFlowRun } from './replay';
import { moveToDraft, publishFlow } from './versions';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
type Answer = { ok: true; status: number; body: string } | { ok: false; error: string };
const answer = (status: number, body: unknown): Answer => ({ ok: true, status, body: JSON.stringify(body) });
const took = () => answer(200, { SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } });
const refusal = (code: number) => answer(400, { RestException: { Code: code } });
const NOON = '2027-04-13T12:00:00+05:30', NIGHT = '2027-04-13T23:00:00+05:30', NEXT_NOON = '2027-04-14T12:00:00+05:30';

describe.skipIf(!fixtureDatabaseUrls())('The Send SMS step of a flow (v2.3-b, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, numbers = 0;
  let sent: { to: string; text: string }[] = [], reply: () => Answer = took;

  const template = async (t: TenantFixture, extra: Record<string, unknown> = {}): Promise<string> => {
    const category = (extra.category as string) ?? 'service_implicit';
    const [sender] = await q<{ id: string }>(`INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3) RETURNING id`,
      [t.accountId, `S${randomUUID().slice(0, 8)}`, category === 'promotional' ? 'promotional' : 'service']);
    const all = { account_id: t.accountId, name: `t ${randomUUID().slice(0, 8)}`, body: 'Hi {#alphanumeric#}, your order is ready', variables: JSON.stringify([{ name: 'name', tag: 'alphanumeric' }]),
      dlt_template_id: `11071600000${String(10_000 + numbers++)}`, category, sender_id: sender.id, tested_at: new Date(), ...extra };
    return (await q<{ id: string }>(`INSERT INTO sms_templates(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  };
  const promo = () => template(a, { category: 'promotional', body: 'Sale for {#alphanumeric#}. Stop: {#url#}', url_host: new URL(appOrigin()).hostname,
    variables: JSON.stringify([{ name: 'name', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]) });
  const flow = async (config: Record<string, unknown>, o: { t?: TenantFixture; status?: string; scope?: string } = {}) => {
    const t = o.t ?? a, id = randomUUID();
    await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,$3,'SMS',$4,'keyword',$5,'start',$6)`, [id, t.accountId, t.users.owner.userId, o.status ?? 'active', JSON.stringify({ keywords: [`k${id.slice(0, 8)}`] }), o.scope ?? 'whatsapp']);
    for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'sms' }], ['sms', 'send_sms', { delay_seconds: 60, next_node_key: '', ...config }], ['other', 'end', {}]] as const)
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [t.accountId, id, key, type, JSON.stringify(cfg)]);
    return id;
  };
  /** A run about to do its SMS step when the step's delay ends. */
  const waiting = async (flowId: string, columns: Record<string, unknown> = {}) => {
    const all = { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone: `9198765${String(10_000 + numbers++)}`, ...columns };
    const [contact] = await q<{ id: string; phone: string }>(`INSERT INTO contacts(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id, phone`, Object.values(all));
    const conversation = randomUUID(), run = randomUUID();
    await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$2,$3,$4,'open')", [conversation, a.accountId, a.users.owner.userId, contact.id]);
    await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
      VALUES($1,$2,$3,$4,$5,$6,'active','sms',1,now())`, [run, a.accountId, flowId, a.users.owner.userId, contact.id, conversation]);
    return { run, conversation, contact };
  };
  const at = async <T>(clock: string, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(clock) });
    try { return await work(); } finally { vi.useRealTimers(); }
  };
  const fire = async (run: string, clock = NOON) => {
    // The run is as old as the clock of this test says, not months late.
    await q('UPDATE flow_runs SET started_at=$2, last_advanced_at=$2 WHERE id=$1', [run, clock]);
    return at(clock, () => withJobScope({ accountId: a.accountId, role: 'owner' }, () =>
    handleFlowTimer({ accountId: a.accountId, runId: run, nodeKey: 'sms', seq: 1, kind: 'delay' })));
  };
  /** What a worker that died right after the send leaves: the run still at the step, its timer still due. */
  const died = (run: string) => q("UPDATE flow_runs SET status='active',current_node_key='sms',transition_seq=1,reprompt_count=0,delay_until=now(),ended_at=NULL,end_reason=NULL WHERE id=$1", [run]);
  const runOf = async (run: string) => (await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run]))[0];
  const events = async (run: string) => (await q<{ event_type: string; reason: string | null }>("SELECT event_type, payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND node_key='sms' ORDER BY created_at, id", [run]))
    .map((e) => (e.reason ? `${e.event_type}:${e.reason}` : e.event_type));
  const messages = (run: string) => q<{ id: string; status: string; reason_code: string | null; source: string; intent_key: string }>(
    'SELECT id, status, reason_code, source, intent_key FROM sms_messages WHERE source_ref=$1 ORDER BY created_at', [run]);
  const job = async (run: string) => (await q<{ status: string; run_at: Date; lane_key: string; payload: Record<string, unknown> }>(
    "SELECT j.status, j.run_at, j.lane_key, j.payload FROM jobs j JOIN sms_messages m ON j.dedupe_key='sms:'||m.id WHERE m.source_ref=$1", [run]))[0];
  const runJob = async (run: string, clock: string) => at(clock, async () => handleSmsSendJob(a.accountId, (await job(run)).payload, { attempts: 1, maxAttempts: 5 }));
  const publish = (flowId: string, t = a, role: FixtureRole = 'owner') => withTenant({ accountId: t.accountId, userId: t.users[role].userId, role }, (tx) =>
    publishFlow(tx, { accountId: t.accountId, flowId, userId: t.users[role].userId, role, caps: ALL_CAPABILITIES }));
  /** Why a failed run may not be replayed ('replayed' when it was): an admin's Replay, and what a member sees on the run's page. */
  const replay = async (flowId: string, run: string) => {
    const seen = await withTenant({ accountId: a.accountId, userId: a.users.agent.userId, role: 'agent' }, (tx) => inspectReplayable(tx, a.accountId, flowId, run));
    const done = await withTenant({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, (tx) =>
      replayFlowRun(tx, { accountId: a.accountId, flowId, runId: run, userId: a.users.admin.userId })).then(() => 'replayed', (e: { reason?: string }) => e.reason ?? e);
    expect(seen?.replayable).toEqual(done === 'replayed' ? { ok: true } : { ok: false, reason: done });
    return done;
  };
  /** A live flow with a run about to do its SMS step on the published version. */
  const live = async (config: Record<string, unknown>, columns: Record<string, unknown> = {}) => {
    const flowId = await flow(config, { status: 'draft' });
    const { version } = await publish(flowId);
    const made = await waiting(flowId, columns);
    await q('UPDATE flow_runs SET flow_version_id=$2 WHERE id=$1', [made.run, version.id]);
    return { ...made, flowId };
  };
  const limitOfOne = async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end,weekly_marketing_limit) VALUES($1,false,1260,540,1)', [a.accountId]);
  };
  const hello = { name: { type: 'static', value: '{{contact.name}}' } };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23bf' }));
  }, 120_000);
  beforeEach(async () => {
    // Fixed here: a stop link with a port, as in CI's APP_URL, is refused.
    vi.stubEnv('APP_URL', 'https://app.test');
    vi.stubEnv('SMS_ENABLED', 'true');
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = []; reply = took;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const form = new URLSearchParams(init.body);
      sent.push({ to: form.get('To')!.slice(1), text: form.get('Body')! });
      return reply();
    });
    const both = [[a.accountId, b.accountId]];
    for (const table of ['flows', 'sms_messages', 'outbound_intents', 'send_guard_ledger', 'send_guard_settings', 'sms_templates', 'sms_senders', 'sms_connections', 'contacts'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, both);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', both);
    await q("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123')",
      [a.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('sends once, also when the job runs again after the worker died, and logs neither text nor number', async () => {
    const { run, contact } = await waiting(await flow({ sms_template_id: await template(a), values: hello }));
    expect(await fire(run)).toBe('fired');
    expect(sent).toEqual([{ to: contact.phone, text: 'Hi Asha, your order is ready' }]);
    expect(await messages(run)).toMatchObject([{ status: 'accepted', source: 'flow', intent_key: `flow:${run}:sms:2:0` }]);
    expect(await job(run)).toMatchObject({ status: 'done' });
    await died(run);
    await fire(run);
    expect(sent).toHaveLength(1);
    expect((await runOf(run)).status).toBe('completed');
    expect(JSON.stringify(await q('SELECT payload FROM flow_run_events WHERE flow_run_id=$1', [run]))).not.toMatch(new RegExp(`Asha|${contact.phone}`));
  });

  it('a clear refusal takes the Failed path; without one the run ends', async () => {
    reply = () => refusal(21211);
    const id = await template(a);
    const withPath = await waiting(await flow({ sms_template_id: id, values: hello, failure_next: 'other' }));
    await fire(withPath.run);
    expect(await runOf(withPath.run)).toMatchObject({ status: 'completed' });
    const without = await waiting(await flow({ sms_template_id: id, values: hello }));
    await fire(without.run);
    expect(await runOf(without.run)).toEqual({ status: 'failed', end_reason: 'send_sms_failed' });
  });

  it('an unclear answer never takes the Failed path and is only sent again by an admin, once', async () => {
    reply = () => ({ ok: false, error: 'timeout' });
    const { run } = await waiting(await flow({ sms_template_id: await template(a), values: hello, failure_next: 'other' }));
    await fire(run);
    expect(await runOf(run)).toEqual({ status: 'failed', end_reason: 'send_sms_failed' });
    expect(await messages(run)).toMatchObject([{ status: 'unclear' }]);
    reply = took;
    await died(run);
    await fire(run);
    expect(sent).toHaveLength(1);
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    const [item] = (await listNeedsReview(admin, { kind: 'flow' })).items;
    expect(item).toMatchObject({ kind: 'flow', can_send_again: true });
    await resolveNeedsReview(admin, item.id, 'send_again');
    const [again] = await q<{ type: string; payload: Record<string, unknown> }>("SELECT type, payload FROM jobs WHERE dedupe_key=$1", [`needs-review:${item.id}`]);
    expect(again.type).toBe('sms.send');
    await handleSmsSendJob(a.accountId, again.payload, { attempts: 1, maxAttempts: 5 });
    await handleSmsSendJob(a.accountId, again.payload, { attempts: 1, maxAttempts: 5 });
    expect(sent).toHaveLength(2);
    expect(await messages(run)).toMatchObject([{ status: 'accepted' }]);
  });

  it('Replay never sends an SMS that may be out or still has its job: after "Send again", a late report or an error of our own', async () => {
    reply = () => ({ ok: false, error: 'timeout' });
    const id = await template(a);
    const one = await live({ sms_template_id: id, values: hello });
    await fire(one.run);
    expect(await replay(one.flowId, one.run)).toBe('needs_reconciliation');
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    const [item] = (await listNeedsReview(admin, { kind: 'flow' })).items;
    await resolveNeedsReview(admin, item.id, 'send_again');
    expect(await replay(one.flowId, one.run)).toBe('needs_reconciliation');
    reply = took;
    const [again] = await q<{ payload: Record<string, unknown> }>('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${item.id}`]);
    await handleSmsSendJob(a.accountId, again.payload, { attempts: 1, maxAttempts: 5 });
    expect(await replay(one.flowId, one.run)).toBe('already_sent');
    expect(sent).toHaveLength(2);

    // "Send again", and then the report of the first attempt: it was delivered.
    reply = () => ({ ok: false, error: 'timeout' });
    const two = await live({ sms_template_id: id, values: hello });
    await fire(two.run);
    await resolveNeedsReview(admin, (await listNeedsReview(admin, { kind: 'flow' })).items[0].id, 'send_again');
    await q("UPDATE sms_messages SET status='delivered' WHERE source_ref=$1", [two.run]);
    expect(await replay(two.flowId, two.run)).toBe('already_sent');

    // Our own error between the row and the call: no send record, but the job of the SMS still waits.
    const three = await live({ sms_template_id: id, values: hello });
    await fire(three.run);
    await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
    await q("UPDATE sms_messages SET status='queued' WHERE source_ref=$1", [three.run]);
    expect(await replay(three.flowId, three.run)).toBe('needs_reconciliation');

    // A clear refusal can still be replayed.
    reply = () => refusal(21211);
    const four = await live({ sms_template_id: id, values: hello });
    await fire(four.run);
    expect(await replay(four.flowId, four.run)).toBe('replayed');
  });

  it('"it was sent" in Needs review settles the SMS, and a delivery report takes it off the list', async () => {
    reply = () => ({ ok: false, error: 'timeout' });
    const flowId = await flow({ sms_template_id: await template(a), values: hello });
    const [one, two] = [await waiting(flowId), await waiting(flowId)];
    await fire(one.run);
    await fire(two.run);
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    await q("UPDATE sms_messages SET status='delivered' WHERE source_ref=$1", [two.run]);
    const { items } = await listNeedsReview(admin, { kind: 'flow' });
    expect(items).toHaveLength(1);
    await resolveNeedsReview(admin, items[0].id, 'was_sent');
    expect(await messages(one.run)).toMatchObject([{ status: 'accepted' }]);
  });

  it('a promotional SMS needs the consent: without it nothing is sent, on the Failed path or on to the next step', async () => {
    const values = { ...hello, stop: { type: 'stop_link' } }, id = await promo();
    const without = await waiting(await flow({ sms_template_id: id, values, next_node_key: 'other' }));
    await fire(without.run);
    expect(await events(without.run)).toContain('error:sms_not_sent');
    expect(await runOf(without.run)).toMatchObject({ status: 'completed' });
    const withPath = await waiting(await flow({ sms_template_id: id, values, failure_next: 'other' }));
    await fire(withPath.run);
    expect(await events(withPath.run)).not.toContain('error:sms_not_sent');
    expect(sent).toEqual([]);
    const yes = await waiting(await flow({ sms_template_id: id, values }), { sms_opted_in_at: new Date('2027-01-01') });
    await fire(yes.run);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(new RegExp(`^Sale for Asha\\. Stop: ${appOrigin()}/u/`));
  });

  it('a promotional SMS outside its hours waits in the promotional lane, the run goes on, and it goes out once in the morning', async () => {
    const { run } = await waiting(await flow({ sms_template_id: await promo(), values: { ...hello, stop: { type: 'stop_link' } } }), { sms_opted_in_at: new Date('2027-01-01') });
    await fire(run, NIGHT);
    expect(sent).toEqual([]);
    expect(await runOf(run)).toMatchObject({ status: 'completed' });
    expect(await events(run)).toContain('limit_reached:sms_waits');
    const held = await job(run);
    expect(held).toMatchObject({ status: 'pending', lane_key: `sms:promo:${a.accountId}` });
    expect(held.run_at.getTime()).toBeGreaterThanOrEqual(new Date('2027-04-14T10:00:00+05:30').getTime());
    await runJob(run, NEXT_NOON);
    await runJob(run, NEXT_NOON);
    expect(sent).toHaveLength(1);
  });

  it('a waiting SMS that is refused later gives its place in the weekly limit back, one that may be out does not', async () => {
    await limitOfOne();
    const config = { sms_template_id: await promo(), values: { ...hello, stop: { type: 'stop_link' } } }, yes = { sms_opted_in_at: new Date('2027-01-01') };
    const places = (contact: string) => q('SELECT 1 FROM send_guard_ledger WHERE account_id=$1 AND contact_id=$2', [a.accountId, contact]);
    const held = await waiting(await flow(config), yes);
    await fire(held.run, NIGHT);
    expect(await places(held.contact.id)).toHaveLength(1);
    await q('UPDATE contacts SET sms_opted_out_at=now() WHERE id=$1', [held.contact.id]);
    await runJob(held.run, NEXT_NOON);
    expect(await messages(held.run)).toMatchObject([{ status: 'skipped', reason_code: 'opted_out' }]);
    expect(await places(held.contact.id)).toEqual([]);

    const sentOne = await waiting(await flow(config), yes);
    await fire(sentOne.run, NIGHT);
    await runJob(sentOne.run, NEXT_NOON);
    await runJob(sentOne.run, NEXT_NOON);
    expect(await places(sentOne.contact.id)).toHaveLength(1);

    // The first attempt was unclear; "Send again" is refused because the person pressed the stop link meanwhile.
    reply = () => ({ ok: false, error: 'timeout' });
    const maybe = await waiting(await flow(config), yes);
    await fire(maybe.run);
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    await resolveNeedsReview(admin, (await listNeedsReview(admin, { kind: 'flow' })).items[0].id, 'send_again');
    await q('UPDATE contacts SET sms_opted_out_at=now() WHERE id=$1', [maybe.contact.id]);
    await runJob(maybe.run, NOON);
    expect(await messages(maybe.run)).toMatchObject([{ status: 'skipped' }]);
    expect(await places(maybe.contact.id)).toHaveLength(1);
    expect(sent).toHaveLength(2);
  });

  it('an SMS that waited more than 48 hours is not sent any more, on or off', async () => {
    const config = { sms_template_id: await promo(), values: { ...hello, stop: { type: 'stop_link' } } };
    for (const on of ['true', '']) {
      vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
      const { run } = await waiting(await flow(config), { sms_opted_in_at: new Date('2027-01-01') });
      await fire(run, NIGHT);
      await q("UPDATE sms_messages SET created_at=now() - interval '49 hours' WHERE source_ref=$1", [run]);
      vi.stubEnv('SMS_CAMPAIGNS_ENABLED', on);
      await runJob(run, NEXT_NOON);
      expect(await messages(run)).toMatchObject([{ status: 'skipped', reason_code: 'waited_too_long' }]);
    }
    expect(sent).toEqual([]);
  });

  it('after "Send again" the 48 hours count from there, and then the SMS ends', async () => {
    reply = () => ({ ok: false, error: 'timeout' });
    const { run } = await waiting(await flow({ sms_template_id: await template(a), values: hello }));
    await fire(run);
    await q("UPDATE sms_messages SET created_at=now() - interval '5 days' WHERE source_ref=$1", [run]);
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    await resolveNeedsReview(admin, (await listNeedsReview(admin, { kind: 'flow' })).items[0].id, 'send_again');
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    await expect(runJob(run, NOON)).rejects.toMatchObject({ name: 'JobHeldError' });
    expect(await messages(run)).toMatchObject([{ status: 'unclear' }]);
    await q('ALTER TABLE outbound_intents DISABLE TRIGGER set_updated_at');
    try { await q("UPDATE outbound_intents SET updated_at=now() - interval '49 hours' WHERE account_id=$1", [a.accountId]); } finally { await q('ALTER TABLE outbound_intents ENABLE TRIGGER set_updated_at'); }
    await runJob(run, NOON);
    expect(await messages(run)).toMatchObject([{ status: 'skipped', reason_code: 'waited_too_long' }]);
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    reply = took;
    await runJob(run, NOON);
    expect(sent).toHaveLength(1);
  });

  it('"too many calls" leaves the SMS to its own job', async () => {
    reply = () => answer(429, {});
    const { run } = await waiting(await flow({ sms_template_id: await template(a), values: hello, failure_next: 'other' }));
    await fire(run);
    expect(await messages(run)).toMatchObject([{ status: 'queued', reason_code: 'rate_limited' }]);
    expect(await job(run)).toMatchObject({ status: 'pending' });
    reply = took;
    await runJob(run, NOON);
    expect(sent).toHaveLength(2);
    expect(await messages(run)).toMatchObject([{ status: 'accepted' }]);
  });

  it('switched off: the step is skipped, what waits keeps waiting, and it cannot be published', async () => {
    const id = await template(a), promoId = await promo();
    const held = await waiting(await flow({ sms_template_id: promoId, values: { ...hello, stop: { type: 'stop_link' } } }), { sms_opted_in_at: new Date('2027-01-01') });
    await fire(held.run, NIGHT);
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    await expect(runJob(held.run, NEXT_NOON)).rejects.toMatchObject({ name: 'JobHeldError' });
    expect(await messages(held.run)).toMatchObject([{ status: 'queued' }]);
    const { run } = await waiting(await flow({ sms_template_id: id, values: hello, next_node_key: 'other' }));
    await fire(run);
    expect(await events(run)).toContain('error:sms_off');
    expect(await runOf(run)).toMatchObject({ status: 'completed' });
    expect(await messages(run)).toEqual([]);
    expect(sent).toEqual([]);
    await expect(publish(await flow({ sms_template_id: id, values: hello }, { status: 'draft' }))).rejects.toMatchObject({ code: 'invalid' });
  });

  it('a promotional SMS without the stop link goes live only by an admin', async () => {
    const id = await template(a, { category: 'promotional' });
    const without = () => flow({ sms_template_id: id, values: hello }, { status: 'draft' });
    const refused = { code: 'invalid', detail: { issues: expect.arrayContaining([expect.objectContaining({ severity: 'error', node_key: 'sms', field: 'values' })]) } };
    await expect(publish(await without(), a, 'agent')).rejects.toMatchObject(refused);
    // A caller that does not say who publishes is no admin.
    const unnamed = await without();
    await expect(withTenant({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, (tx) =>
      publishFlow(tx, { accountId: a.accountId, flowId: unnamed, userId: a.users.owner.userId, caps: ALL_CAPABILITIES }))).rejects.toMatchObject(refused);
    await expect(publish(await without(), a, 'admin')).resolves.toBeTruthy();
    // With the stop link, or a service SMS, an agent publishes as before.
    await expect(publish(await flow({ sms_template_id: await promo(), values: { ...hello, stop: { type: 'stop_link' } } }, { status: 'draft' }), a, 'agent')).resolves.toBeTruthy();
    await expect(publish(await flow({ sms_template_id: await template(a), values: hello }, { status: 'draft' }), a, 'agent')).resolves.toBeTruthy();
    // A draft with test numbers runs for real phones too.
    const testing = await flow({ sms_template_id: id, values: hello });
    await q("UPDATE flows SET test_numbers='{919876500000}' WHERE id=$1", [testing]);
    const toDraft = (role: FixtureRole) => withTenant({ accountId: a.accountId, userId: a.users[role].userId, role }, (tx) => moveToDraft(tx, { accountId: a.accountId, flowId: testing, userId: a.users[role].userId, role }));
    await expect(toDraft('agent')).rejects.toMatchObject(refused);
    await expect(toDraft('admin')).resolves.toBeTruthy();
  });

  it('a paused bot sends nothing', async () => {
    const { run, conversation } = await waiting(await flow({ sms_template_id: await template(a), values: hello, failure_next: 'other' }));
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [conversation]);
    await fire(run);
    expect(sent).toEqual([]);
  });

  it('publishing takes only a live, tested template of this workspace whose values fit; another workspace\'s sends nothing either', async () => {
    const draft = (sms_template_id: string, values: unknown = hello, scope = 'whatsapp') => flow({ sms_template_id, values }, { status: 'draft', scope });
    const foreign = await template(b);
    for (const [id, values, scope] of [
      [foreign], [randomUUID()], [await template(a, { archived_at: new Date() })], [await template(a, { is_code: true })], [await template(a, { tested_at: null })],
      [await template(a), {}], [await template(a), { name: { type: 'static', value: 'x'.repeat(41) } }], [await template(a), { name: { type: 'stop_link' } }], [await template(a), hello, 'instagram'],
    ] as [string, unknown?, string?][]) await expect(publish(await draft(id, values, scope))).rejects.toMatchObject({ code: 'invalid' });
    await expect(publish(await draft(await template(a)))).resolves.toBeTruthy();
    const { run } = await waiting(await flow({ sms_template_id: foreign, values: hello }));
    await fire(run);
    expect(await runOf(run)).toEqual({ status: 'failed', end_reason: 'send_sms_failed' });
    expect(await messages(run)).toEqual([]);
    expect(sent).toEqual([]);
  });
});
