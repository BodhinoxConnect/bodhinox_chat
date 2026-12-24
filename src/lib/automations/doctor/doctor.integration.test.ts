// v1.5-k on PostgreSQL: what each check finds, what is never stored, tenancy, the daily job, Explain with an in-process
// model, and that nothing but the result row is written. No network.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { explainFindings, mergeExplanations } from './explain';
import { findingsHash, finishList, keywordClashes, type KeywordItem } from './rules';
import { HEALTH_SCAN_JOB, requestHealthScan, resetHealthScheduleForTests, runHealthScan, scanWorkspace, scheduleHealthScans, storeRun } from './scan';
import { loadStepTemplate, stepTemplateRefusal } from '@/lib/sequences/templates';
import { HEALTH_SIGNALS } from './signals';
import { readLatestRun } from './store';
import type { HealthFinding } from './types';

const SECRET = 'Asha Private said hello';
const PHONE = '14155550100';
const KEYWORD = 'secretprice';

describe.skipIf(!fixtureDatabaseUrls())('automation health on PostgreSQL (v1.5-k)', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const ids: Record<string, Record<string, string>> = {};
  const sql = async (text: string, values: unknown[] = []) => (await fixtureOwnerPool().query(text, values)).rows;
  const one = async (text: string, values: unknown[]) => (await sql(`${text} RETURNING id`, values))[0].id as string;
  const both = () => [t.a.accountId, t.b.accountId];
  const runs = (account: string) => sql('SELECT * FROM automation_health_runs WHERE account_id=$1 ORDER BY day', [account]);
  const job = (account: string) => ({ id: randomUUID(), type: HEALTH_SCAN_JOB, tenant_id: account, payload: {}, attempts: 1, max_attempts: 2, lease_token: randomUUID() }) as Job;

  /** One case per check. `share` makes the counts of the two workspaces differ. */
  async function seed(w: TenantFixture, share: number) {
    const a = w.accountId, u = w.users.owner.userId;
    const flow = await one("INSERT INTO flows(account_id,user_id,name,status,trigger_type,created_at) VALUES($1,$2,$3,'draft','keyword',now()-interval '20 days')", [a, u, `Order help ${share}`]);
    const nodes = [
      // Points at a step that does not exist, so the publish check fails (a step with no next step is allowed).
      { node_key: 'ask', node_type: 'send_message', config: { text: SECRET, next_node_key: 'gone_step' } },
      { node_key: 'promo', node_type: 'send_template', config: { template_name: 'gone_template', language: 'en_US' } },
    ];
    const version = await one(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes)
      VALUES($1,$2,1,'keyword',$3,'ask','{"on_timeout_hours":24}','whatsapp',$4)`, [a, flow, JSON.stringify({ keywords: [KEYWORD], match_type: 'exact' }), JSON.stringify(nodes)]);
    await sql("UPDATE flows SET published_version_id=$2, status='active' WHERE id=$1", [flow, version]);
    const run = (status: string, startedHoursAgo: number, reason: string | null = null, contact: string | null = null, conversation: string | null = null) => one(
      `INSERT INTO flow_runs(account_id,flow_id,flow_version_id,user_id,status,current_node_key,end_reason,vars,started_at,last_advanced_at,ended_at,contact_id,conversation_id)
       VALUES($1,$2,$3,$4,$5,'ask',$6,$7,now()-make_interval(hours=>$8),now()-make_interval(hours=>$8),CASE WHEN $5='active' THEN NULL ELSE now()-interval '1 hour' END,$9,$10)`,
      [a, flow, version, u, status, reason, JSON.stringify({ note: SECRET, phone: PHONE }), startedHoursAgo, contact, conversation]);
    for (let i = 0; i < 3 * share; i += 1) await run('failed', 2, 'send_failed');
    for (let i = 0; i < 3; i += 1) await run('failed', 2, `${SECRET} ${PHONE}`);
    for (let i = 0; i < 12; i += 1) {
      const id = await run('timed_out', 48, 'timeout');
      await sql("INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key) VALUES($1,$2,'node_entered','ask'),($1,$2,'node_entered','ask')", [a, id]);
    }
    for (const age of [24 * 5, 1]) {
      // One open run per conversation.
      const contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Customer')", [a, u, `9100${share}${age}000000`]);
      const conversation = await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)', [a, u, contact, w.whatsappConfigId]);
      await run('active', age, null, contact, conversation);
    }

    await sql("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,'paused_template','en_US','x','PAUSED')", [a, u]);
    const rule = await one(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,channel,is_active)
      VALUES($1,$2,'Price rule','keyword_match',$3,'whatsapp',true)`, [a, u, JSON.stringify({ keywords: [` ${KEYWORD.toUpperCase()} `], match_type: 'exact' })]);
    await sql(`INSERT INTO automation_steps(account_id,automation_id,step_type,position,step_config) VALUES($1,$2,'send_template',0,'{"template_name":"paused_template","language":"en_US"}'),
      ($1,$2,'send_message',1,'{}')`, [a, rule]);
    const log = (age: string) => sql(`INSERT INTO automation_logs(account_id,automation_id,user_id,trigger_event,status,created_at,error_message,steps_executed)
      VALUES($1,$2,$3,'keyword_match','failed',now()-$4::interval,$5,$6)`, [a, rule, u, age, `No address for +${PHONE}`,
      JSON.stringify([{ step_type: 'wait', status: 'success', detail: SECRET }, { step_type: 'send_template', status: 'failed', detail: SECRET }])]);
    for (let i = 0; i < 3; i += 1) await log('1 hour');
    // Still running: a rule run is 'failed' until it ends.
    await log('1 minute');
    await sql("INSERT INTO automation_pending_executions(account_id,automation_id,user_id,next_step_position,run_at) VALUES($1,$2,$3,1,now()-interval '3 hours')", [a, rule, u]);

    const sequence = await one("INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp','Care','active')", [a]);
    const message = await one("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,template_name,template_language,active) VALUES($1,$2,1,1,'days','gone_template','en_US',true)", [a, sequence]);
    const subscription = await one('INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id) VALUES($1,$2,$3)', [a, sequence, w.contactId]);
    for (let i = 1; i <= 3; i += 1)
      await sql(`INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,reason,created_at,updated_at)
        VALUES($1,$2,now()-make_interval(hours=>$6),$3,$4,$5,'failed','provider_rejected',now()-interval '2 hours',now()-interval '1 hour')`, [a, subscription, sequence, message, w.contactId, i]);

    await sql("UPDATE whatsapp_config SET status='disconnected', display_name=$2 WHERE account_id=$1", [a, `+${PHONE}`]);
    for (let i = 0; i < 3; i += 1) await sql("INSERT INTO ai_reply_events(account_id,outcome,reason) VALUES($1,'skipped','plan_ai_limit')", [a]);
    ids[a] = { flow, version, rule, sequence };
  }

  beforeAll(async () => {
    t = await createTenantPair({ label: 'v15k' });
    await seed(t.a, 1);
    await seed(t.b, 2);
    // A live Instagram rule, and an account that lost its access.
    await sql("INSERT INTO automations(account_id,user_id,name,trigger_type,channel,is_active) VALUES($1,$2,'IG rule','new_message_received','instagram',true)", [t.a.accountId, t.a.users.owner.userId]);
    await sql("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,status) VALUES($1,$2,'shop_handle','test-only','token_invalid')", [t.a.accountId, String(Date.now())]);
    await sql(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro' ON CONFLICT DO NOTHING`, [t.a.accountId]);
    await sql("UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true WHERE account_id=$1", [t.a.accountId]);
    await sql(`INSERT INTO ai_workspace_settings(account_id,insights_enabled) VALUES($1,true) ON CONFLICT(account_id) DO UPDATE SET insights_enabled=true`, [t.a.accountId]);
  });
  beforeEach(async () => {
    vi.stubEnv('AI_AUTOMATION_DOCTOR_ENABLED', 'true');
    vi.stubEnv('AI_ENABLED', 'true');
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in this test'); }));
    resetHealthScheduleForTests();
    await sql('DELETE FROM automation_health_runs WHERE account_id=ANY($1::uuid[])', [both()]);
    await sql('DELETE FROM jobs WHERE type=$1', [HEALTH_SCAN_JOB]);
  });
  afterEach(() => { setAiTransportForTests(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (t) {
      await sql('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [both()]);
      await cleanupTenants(both());
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('finds one case per check', async () => {
    const { findings, failedSignals, truncated } = await scanWorkspace(t.a.accountId);
    expect(failedSignals).toEqual([]);
    expect(truncated).toBe(false);
    const { flow, rule, sequence } = ids[t.a.accountId];
    const of = (name: string) => findings.filter((f) => f.rule === name);
    expect(of('flow_step_failing').map((f) => [f.item.id, f.step, f.reason, f.facts])).toEqual(expect.arrayContaining([
      [flow, { key: 'ask', type: 'send_message' }, 'send_failed', { failed: 3, started: 20 }],
      [flow, { key: 'ask', type: 'send_message' }, 'other', { failed: 3, started: 20 }],
    ]));
    // The run logged a minute ago may still be going.
    expect(of('rule_step_failing')).toMatchObject([{ item: { id: rule }, step: { type: 'send_template' }, facts: { failed: 3, started: 3 } }]);
    expect(of('sequence_failing')).toMatchObject([{ item: { id: sequence }, reason: 'provider_rejected', facts: { failed: 3 } }]);
    expect(of('flow_runs_stuck')).toMatchObject([{ item: { id: flow }, facts: { stuck: 1 } }]);
    expect(of('rule_runs_stuck')).toMatchObject([{ item: { id: rule }, facts: { stuck: 1 } }]);
    expect(of('step_drop_off')).toMatchObject([{ item: { id: flow }, step: { key: 'ask' }, facts: { timed_out: 12, entered: 12, percent: 100 } }]);
    expect(of('publish_check_failed').map((f) => f.item.id)).toEqual(expect.arrayContaining([flow, rule]));
    expect(of('keyword_clash')).toMatchObject([{ item: { id: rule }, reason: 'flow_blocks_rule', facts: { keywords: 1 }, related: [{ id: flow }] }]);
    expect(of('template_missing').map((f) => [f.item.id, f.label]).sort()).toEqual([[flow, 'gone_template'], [sequence, 'gone_template']].sort());
    expect(of('template_unsendable')).toMatchObject([{ item: { id: rule }, label: 'paused_template', reason: 'paused' }]);
    expect(of('number_disconnected')).toMatchObject([{ item: { id: t.a.whatsappConfigId, name: null }, reason: 'disconnected' }]);
    expect(of('instagram_disconnected')).toMatchObject([{ item: { name: 'shop_handle' }, reason: 'token_invalid' }]);
    expect(of('ai_not_replying')).toMatchObject([{ reason: 'plan_ai_limit', facts: { events: 3 } }]);
  });

  it('counts failures of live items only, and of a flow’s live version', async () => {
    const { accountId: a, users, contactId } = t.b;
    const u = users.owner.userId;
    const made: [string, string][] = [];
    const make = async (table: string, text: string, values: unknown[]) => { const id = await one(text, values); made.push([table, id]); return id; };
    const flow = async (name: string) => {
      const id = await make('flows', "INSERT INTO flows(account_id,user_id,name,status,trigger_type) VALUES($1,$2,$3,'draft','manual')", [a, u, name]);
      const version = (n: number) => one(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes)
        VALUES($1,$2,$3,'manual','{}','ask','{}','whatsapp','[{"node_key":"ask","node_type":"send_message","config":{"text":"x"}}]')`, [a, id, n]);
      return { id, version };
    };
    const fail = async (flowId: string, version: string | null) => {
      for (let i = 0; i < 14; i += 1) await sql(`INSERT INTO flow_runs(account_id,flow_id,flow_version_id,user_id,status,current_node_key,end_reason,started_at,last_advanced_at,ended_at)
        VALUES($1,$2,$3,$4,$5,'ask','send_failed',now()-interval '2 hours',now()-interval '2 hours',now()-interval '1 hour')`, [a, flowId, version, u, i < 4 ? 'failed' : 'timed_out']);
    };
    try {
      const draft = await flow('Draft');
      await fail(draft.id, null);
      const paused = await flow('Paused');
      const pausedVersion = await paused.version(1);
      await sql("UPDATE flows SET published_version_id=$2, status='paused' WHERE id=$1", [paused.id, pausedVersion]);
      await fail(paused.id, pausedVersion);
      const repaired = await flow('Repaired');
      const broken = await repaired.version(1);
      await sql("UPDATE flows SET published_version_id=$2, status='active' WHERE id=$1", [repaired.id, broken]);
      await fail(repaired.id, broken);
      const rule = await make('automations', "INSERT INTO automations(account_id,user_id,name,trigger_type,channel,is_active) VALUES($1,$2,'Off','new_message_received','whatsapp',true)", [a, u]);
      for (let i = 0; i < 3; i += 1) await sql(`INSERT INTO automation_logs(account_id,automation_id,user_id,trigger_event,status,created_at,steps_executed)
        VALUES($1,$2,$3,'new_message_received','failed',now()-interval '1 hour','[{"step_type":"send_message","status":"failed"}]')`, [a, rule, u]);
      const sequence = await make('sequences', "INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp','Held','active')", [a]);
      const message = await one("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,wa_text,active) VALUES($1,$2,1,1,'days','x',true)", [a, sequence]);
      const subscription = await one('INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id) VALUES($1,$2,$3)', [a, sequence, contactId]);
      for (let i = 1; i <= 3; i += 1) await sql(`INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,reason,created_at,updated_at)
        VALUES($1,$2,now()-make_interval(hours=>$6),$3,$4,$5,'failed','provider_rejected',now()-interval '2 hours',now()-interval '1 hour')`, [a, subscription, sequence, message, contactId, i]);
      const failing = async () => {
        const { findings, failedSignals } = await scanWorkspace(a);
        expect(failedSignals).toEqual([]);
        const rows = findings.filter((f) => ['flow_step_failing', 'step_drop_off', 'rule_step_failing', 'sequence_failing'].includes(f.rule) && made.some(([, id]) => id === f.item.id));
        for (const row of rows) if (row.rule !== 'step_drop_off') expect(Date.parse(row.last_at!)).toBeLessThan(Date.now());
        return rows.map((f) => `${f.rule}:${f.item.id}`).sort();
      };
      // Live: the failing flow, rule and sequence. The draft's test runs and the paused flow are not.
      expect(await failing()).toEqual([`flow_step_failing:${repaired.id}`, `step_drop_off:${repaired.id}`, `rule_step_failing:${rule}`, `sequence_failing:${sequence}`].sort());
      await sql('UPDATE flows SET published_version_id=$2 WHERE id=$1', [repaired.id, await repaired.version(2)]);
      await sql('UPDATE automations SET is_active=false WHERE id=$1', [rule]);
      await sql("UPDATE sequences SET status='paused' WHERE id=$1", [sequence]);
      expect(await failing()).toEqual([]);
    } finally {
      await sql('DELETE FROM sequence_message_sends WHERE sequence_id=ANY($1::uuid[])', [made.map(([, id]) => id)]);
      for (const [table, id] of made.reverse()) await sql(`DELETE FROM ${table} WHERE id=$1`, [id]);
    }
  });

  it('judges a sequence’s template as its sender does', async () => {
    const { accountId: a, users } = t.b;
    const names = ['tpl_pending', 'tpl_language', 'tpl_mixed', 'tpl_none'];
    for (const [name, language, status] of [['tpl_pending', 'en_US', 'PENDING'], ['tpl_language', 'es', 'APPROVED'], ['tpl_mixed', 'en_US', 'PAUSED'], ['tpl_mixed', 'es', 'APPROVED'], ['tpl_none', 'en_US', 'PAUSED'], ['tpl_none', 'es', 'PENDING']])
      await sql("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,$3,$4,'x',$5)", [a, users.owner.userId, name, language, status]);
    const sequence = await one("INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp','Templates','active')", [a]);
    try {
      const steps: [string, string | null][] = [['tpl_pending', 'en_US'], ['tpl_language', 'en_US'], ['tpl_mixed', null], ['tpl_mixed', 'EN_us'], ['tpl_none', null], ['tpl_language', 'ES']];
      for (const [index, [name, language]] of steps.entries()) {
        await sql("UPDATE sequence_messages SET template_name=$2, template_language=$3 WHERE sequence_id=$1", [sequence, name, language]);
        if (index === 0) await sql("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,template_name,template_language,active) VALUES($1,$2,1,1,'days',$3,$4,true)", [a, sequence, name, language]);
        const found = (await scanWorkspace(a)).findings.filter((f) => f.item.id === sequence);
        const refused = await withTenant(t.b.context, async (tx) => stepTemplateRefusal(await loadStepTemplate(tx, a, name, language)));
        expect([name, language, found.map((f) => f.rule)]).toEqual([name, language,
          refused === null ? [] : [refused === 'template_not_found' ? 'template_missing' : 'template_unsendable']]);
      }
    } finally {
      await sql('DELETE FROM sequences WHERE id=$1', [sequence]);
      await sql('DELETE FROM message_templates WHERE account_id=$1 AND name=ANY($2::text[])', [a, names]);
    }
  });

  it('stores no customer text, error, detail, variable, keyword or phone number, and logs none', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    await runHealthScan(t.a.accountId);
    const [row] = await runs(t.a.accountId);
    expect(row.findings.length).toBeGreaterThan(10);
    const seen = JSON.stringify(row) + JSON.stringify(spies.map((spy) => spy.mock.calls));
    for (const secret of [SECRET, 'Asha', PHONE, KEYWORD, KEYWORD.toUpperCase(), 'No address']) expect(seen).not.toContain(secret);
  });

  it('keeps two workspaces with the same problems apart', async () => {
    await runHealthScan(t.a.accountId);
    await runHealthScan(t.b.accountId);
    const [[a], [b]] = [await runs(t.a.accountId), await runs(t.b.accountId)];
    const itemIds = (row: { findings: HealthFinding[] }) => row.findings.map((f) => f.item.id).filter(Boolean);
    expect(itemIds(a).filter((id) => itemIds(b).includes(id))).toEqual([]);
    expect(b.findings.find((f: HealthFinding) => f.reason === 'send_failed').facts.failed).toBe(6);
    const viewer = t.a.users.viewer.context;
    expect((await withTenant(viewer, (tx) => readLatestRun(tx, t.a.accountId, 'en')))?.id).toBe(a.id);
    expect(await withTenant(viewer, (tx) => readLatestRun(tx, t.b.accountId, 'en'))).toBeNull();
    expect(await explainFindings({ accountId: t.a.accountId, userId: t.a.users.agent.userId, role: 'agent', runId: b.id, item: null, locale: 'en' })).toEqual({ ok: false, reason: 'not_found' });
    for (const statement of [
      `INSERT INTO automation_health_runs(account_id,day,findings_hash) VALUES('${t.a.accountId}','2020-01-01','${'a'.repeat(64)}')`,
      'UPDATE automation_health_runs SET truncated=true', 'DELETE FROM automation_health_runs'])
      await expect(withTenant(t.a.context, (tx) => tx.$executeRawUnsafe(statement), getPrisma())).rejects.toThrow(/permission denied/);
  });

  it('queues one scan a day per workspace, and running it twice leaves one row', async () => {
    await scheduleHealthScans();
    expect(await scheduleHealthScans()).toBe(0);
    resetHealthScheduleForTests();
    await scheduleHealthScans();
    const queued = await sql('SELECT tenant_id, dedupe_key, max_attempts FROM jobs WHERE type=$1 AND tenant_id=ANY($2::uuid[])', [HEALTH_SCAN_JOB, both()]);
    expect(queued.map((row) => row.tenant_id).sort()).toEqual(both().sort());
    expect(queued[0]).toMatchObject({ max_attempts: 2, dedupe_key: expect.stringMatching(/^automation-health:[0-9a-f-]{36}:\d{4}-\d\d-\d\d$/) });

    await handleJob(job(t.a.accountId));
    const [first] = await runs(t.a.accountId);
    await sql(`UPDATE automation_health_runs SET explanations='{"en":{"x":{"why":"a","next":"b"}}}' WHERE id=$1`, [first.id]);
    await handleJob(job(t.a.accountId));
    const [same, ...more] = await runs(t.a.accountId);
    expect(more).toEqual([]);
    // Same findings: the words stay. Different ones: they go.
    expect(same).toMatchObject({ id: first.id, explanations: { en: { x: { why: 'a' } } } });
    expect(same.scanned_at.getTime()).toBeGreaterThan(first.scanned_at.getTime());
    await storeRun(t.a.accountId, { findings: first.findings.slice(1), truncated: false, failedSignals: [] });
    expect((await runs(t.a.accountId))[0]).toMatchObject({ id: first.id, explanations: {} });
  });

  it('saves a long list with Hindi names and many facts, and says when it was shortened', async () => {
    const size = async (column: string) => (await sql(`SELECT pg_column_size(${column}::text::jsonb) AS bytes, jsonb_array_length(findings) AS n, truncated FROM automation_health_runs WHERE account_id=$1`, [t.a.accountId]))[0];
    const clashing = (count: number, name: string): KeywordItem[] => Array.from({ length: count }, (_, i) => ({ kind: 'flow', id: randomUUID(), name: `${name}${i}`, scope: 'whatsapp',
      numberId: null, createdAt: new Date(1_800_000_000_000 + i), triggers: [{ match_type: 'exact', keywords: ['price'] }] }));
    let largest = 0;
    for (const [name, count, shortened] of [['Orders ', 80, false], ['Offer and price enquiries for the summer sale, branch ', 120, true],
      ['\u0911\u0930\u094d\u0921\u0930 \u0914\u0930 \u0915\u0940\u092e\u0924 \u0915\u0940 \u091c\u093e\u0928\u0915\u093e\u0930\u0940 \u0936\u093e\u0916\u093e ', 120, true]] as const) {
      const found = finishList(keywordClashes(clashing(count, name)));
      await storeRun(t.a.accountId, { ...found, failedSignals: [] });
      const row = await size('findings');
      expect(row).toMatchObject({ n: found.findings.length, truncated: shortened });
      expect(row.n).toBeGreaterThan(50);
      largest = Math.max(largest, row.bytes);
    }
    // The size that used to fail the CHECK, with room to spare under the present one.
    expect(largest).toBeGreaterThan(65_536);
    expect(largest).toBeLessThan(131_072 * 0.75);

    const words = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i).padStart(16, '0'), { why: 'a', next: 'b' }]));
    const stored = mergeExplanations(Object.fromEntries(['en', 'es', 'ko', 'pt', 'hi'].map((locale) => [locale, words(240)])), 'en', {});
    expect(JSON.stringify(stored).length).toBeGreaterThan(50_000);
    await sql('UPDATE automation_health_runs SET explanations=$2 WHERE account_id=$1', [t.a.accountId, JSON.stringify(stored)]);
  });

  it('runs "Check again" once a minute while it waits, and again after it ended', async () => {
    const now = Date.now();
    await requestHealthScan(t.a.accountId, now);
    await requestHealthScan(t.a.accountId, now);
    const jobs = () => sql('SELECT id, status FROM jobs WHERE type=$1 AND tenant_id=$2', [HEALTH_SCAN_JOB, t.a.accountId]);
    expect(await jobs()).toMatchObject([{ status: 'pending' }]);
    await sql("UPDATE jobs SET status='done' WHERE type=$1", [HEALTH_SCAN_JOB]);
    await requestHealthScan(t.a.accountId, now);
    expect(await jobs()).toMatchObject([{ status: 'pending' }]);
  });

  it('does nothing while the switch is off', async () => {
    vi.stubEnv('AI_AUTOMATION_DOCTOR_ENABLED', '1');
    expect(await scheduleHealthScans(Date.now(), true)).toBe(0);
    await handleJob(job(t.a.accountId));
    expect(await runs(t.a.accountId)).toEqual([]);
    expect(await sql('SELECT id FROM jobs WHERE type=$1', [HEALTH_SCAN_JOB])).toEqual([]);
  });

  it('keeps the other checks when one fails, and the earlier row when all fail', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = vi.spyOn(HEALTH_SIGNALS[2], 'read').mockRejectedValue(new Error(SECRET));
    await runHealthScan(t.a.accountId);
    const [row] = await runs(t.a.accountId);
    expect(row.failed_signals).toEqual(['stuck']);
    expect(row.findings.some((f: HealthFinding) => f.rule === 'flow_step_failing')).toBe(true);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(SECRET);
    broken.mockRestore();
    for (const signal of HEALTH_SIGNALS) vi.spyOn(signal, 'read').mockRejectedValue(new Error('down'));
    await expect(runHealthScan(t.a.accountId)).rejects.toThrow('Automation health scan failed');
    expect(await runs(t.a.accountId)).toEqual([row]);
  });

  it('a check that runs too long ends on its own', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HEALTH_SIGNALS[8], 'read').mockImplementation(async (tx) => { await tx.$queryRaw`SELECT pg_sleep(8)::text`; return { findings: [] }; });
    expect((await scanWorkspace(t.a.accountId)).failedSignals).toEqual(['ai_skips']);
  });

  describe('Explain', () => {
    const ask = (runId: string, locale: 'en' | 'ko' = 'en') => explainFindings({
      accountId: t.a.accountId, userId: t.a.users.agent.userId, role: 'agent', runId, item: null, locale,
    });
    const answer = (why = 'Most of these stopped at the same step.') => JSON.stringify({ items: [1, 2, 3, 4, 5].map((n) => ({ ref: `F${n}`, why, next: 'Open it and check.' })) });
    /** Answers with `text()`; `during` runs while the model thinks. */
    const model = (text: () => string, during: () => Promise<unknown> = async () => {}) => {
      const fake = createFakeTransport();
      setAiTransportForTests({ ...fake, chat: async (args) => { const result = await fake.chat(args); await during(); return { ...result, text: text() }; } });
    };
    let runId = '';
    beforeEach(async () => {
      resetFakeCalls();
      await sql("DELETE FROM ai_usage_log WHERE account_id=$1 AND mode='insights'", [t.a.accountId]);
      await runHealthScan(t.a.accountId);
      runId = (await runs(t.a.accountId))[0].id;
    });

    it('makes one call for two requests at once, per language, counted under Insights', async () => {
      let second: unknown;
      model(() => answer(), async () => { second ??= await ask(runId); });
      const first = await ask(runId);
      expect(first).toMatchObject({ ok: true });
      expect(second).toEqual({ ok: false, reason: 'in_progress' });
      expect(fakeCalls()).toHaveLength(1);
      expect(await sql("SELECT mode FROM ai_usage_log WHERE account_id=$1 AND mode='insights'", [t.a.accountId])).toHaveLength(1);
      const sent = JSON.stringify(fakeCalls());
      for (const secret of [SECRET, PHONE, KEYWORD, 'Order help', 'gone_template', 'paused_template', ...Object.values(ids[t.a.accountId])]) expect(sent).not.toContain(secret);

      model(() => answer('첫 단계에서 멈췄어요.'));
      expect(await ask(runId, 'ko')).toMatchObject({ ok: true });
      const [row] = await runs(t.a.accountId);
      expect(Object.keys(row.explanations).sort()).toEqual(['en', 'ko']);
      expect(Object.keys(row.explanations.en)).toEqual(expect.arrayContaining(row.findings.slice(0, 5).map((f: HealthFinding) => f.id)));
      expect(row.explain_claimed_at).toBeNull();
      const shown = await withTenant(t.a.users.viewer.context, (tx) => readLatestRun(tx, t.a.accountId, 'ko'));
      expect(Object.values(shown!.explanations)[0].why).toBe('첫 단계에서 멈췄어요.');
    });

    it('stores nothing when a scan replaced the findings meanwhile', async () => {
      const [{ findings }] = await runs(t.a.accountId);
      model(() => answer(), () => storeRun(t.a.accountId, { findings: findings.slice(1), truncated: false, failedSignals: [] }));
      expect(await ask(runId)).toEqual({ ok: false, reason: 'changed' });
      expect((await runs(t.a.accountId))[0]).toMatchObject({ findings_hash: findingsHash(findings.slice(1)), explanations: {}, explain_claimed_at: null });
    });

    it('ends its claim after a failure or an answer it cannot use', async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const fake = createFakeTransport();
      setAiTransportForTests({ ...fake, chat: async () => { throw new Error('provider down'); } });
      expect(await ask(runId)).toEqual({ ok: false, reason: 'provider_error' });
      expect((await runs(t.a.accountId))[0].explain_claimed_at).toBeNull();
      model(() => answer('It failed 987654 times.'));
      expect(await ask(runId)).toEqual({ ok: false, reason: 'invalid_output' });
      expect((await runs(t.a.accountId))[0]).toMatchObject({ explanations: {}, explain_claimed_at: null });
    });

    it('asks no model when everything is explained', async () => {
      model(() => answer());
      const [{ findings }] = await runs(t.a.accountId);
      const all = Object.fromEntries(findings.map((f: HealthFinding) => [f.id, { why: 'a', next: 'b' }]));
      await sql('UPDATE automation_health_runs SET explanations=$2 WHERE id=$1', [runId, JSON.stringify({ en: all })]);
      expect(await ask(runId)).toEqual({ ok: true, explanations: all });
      expect(fakeCalls()).toEqual([]);
      expect((await runs(t.a.accountId))[0].explain_claimed_at).toBeNull();
    });

    it('changes no automation, run, message or send', async () => {
      const tables = ['flows', 'flow_versions', 'automations', 'automation_steps', 'automation_pending_executions', 'sequences', 'flow_runs', 'messages', 'outbound_intents', 'notifications'];
      const snapshot = async () => Promise.all(tables.map(async (table) => (await sql(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS sum FROM ${table} x WHERE account_id=$1`, [t.a.accountId]))[0].sum));
      const before = await snapshot();
      model(() => answer());
      await runHealthScan(t.a.accountId);
      expect(await ask(runId)).toMatchObject({ ok: true });
      expect(await snapshot()).toEqual(before);
    });
  });

  it('removes rows after 90 days', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const days of [89, 91]) await sql(`INSERT INTO automation_health_runs(account_id,day,findings_hash,created_at)
      VALUES($1,(now()-make_interval(days=>$2))::date,$3,now()-make_interval(days=>$2))`, [t.a.accountId, days, 'a'.repeat(64)]);
    expect((await runDataRetentionSweep()).automationHealthRuns).toBe(1);
    expect(await runs(t.a.accountId)).toHaveLength(1);
  });
});
