// A06 (127) on PostgreSQL: saving flows to a file in one workspace and loading it in another, through the real routes with sessions, CSRF
// and RLS. What each step and trigger puts into a file is in flow-file.test.ts.
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PUT as putFlow } from '@/app/api/flows/[id]/route';
import { POST as postActivate } from '@/app/api/flows/[id]/activate/route';
import { POST as postDuplicate } from '@/app/api/flows/[id]/duplicate/route';
import { PUT as putNumber } from '@/app/api/flows/[id]/number/route';
import { POST as postExport } from '@/app/api/flows/export/route';
import { POST as postImport } from '@/app/api/flows/import/route';
import type { AccountContext } from '@/lib/auth/account';
import type { CustomRole } from '@/lib/auth/custom-roles';
import { disconnectDatabases } from '@/lib/db/prisma';
import { proxy } from '@/proxy';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { exportFlows, FLOW_FILE_LIMITS, importFlows, type ImportedFlow } from './flow-file';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const ENV = { FLOW_FILES_ENABLED: 'true', SMS_ENABLED: 'true', SMS_CAMPAIGNS_ENABLED: 'true', SEND_FALLBACK_ENABLED: 'true', FLOW_EXTRA_STEPS_ENABLED: 'true', AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true', APP_URL: 'https://app.example.test' };
type File = { format: string; version: number; flows: { name: string; steps: { key: string; type: string; settings: Record<string, unknown> }[]; [key: string]: unknown }[] };
type Step = [key: string, type: string, config: object];

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01][SEC-03][DUR-01] flows as a file (A06)', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const answer = async (response: Response) => ({ status: response.status, body: await response.json().catch(() => null), headers: response.headers });
  const save = async (flow_ids: unknown, user: FixtureUser = t.a.users.admin) => answer(await callRoute(postExport, await signedRequest(user, 'POST', '/api/flows/export', { flow_ids })));
  const load = async (file: unknown, user: FixtureUser = t.b.users.agent) => answer(await callRoute(postImport, await signedRequest(user, 'POST', '/api/flows/import', file)));

  async function flow(side: TenantFixture, name: string, steps: Step[], over: { trigger?: string; config?: object; scope?: string; status?: string; numbers?: string[] } = {}) {
    const [{ id }] = await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope,status,test_numbers,execution_count) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,7) RETURNING id::text`,
      [side.accountId, side.users.owner.userId, name, over.trigger ?? 'keyword', JSON.stringify(over.config ?? { keywords: ['hi'] }), steps[0]?.[0] ?? null, over.scope ?? 'whatsapp', over.status ?? 'draft', over.numbers ?? []]);
    for (const [key, type, config] of steps) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config,position_x,position_y) VALUES($1,$2,$3,$4,$5,10,20)', [side.accountId, id, key, type, JSON.stringify(config)]);
    return id as string;
  }
  const named = async (table: string, side: TenantFixture, name: string, more: Record<string, unknown> = {}, column = 'name') => {
    const row = { account_id: side.accountId, [column]: name, ...more }, keys = Object.keys(row);
    return (await q(`INSERT INTO ${table}(${keys.join()}) VALUES(${keys.map((_, i) => `$${i + 1}`).join()}) RETURNING id::text`, Object.values(row)))[0].id as string;
  };
  const by = (side: TenantFixture) => ({ user_id: side.users.owner.userId });
  const flowsOf = async (side: TenantFixture) => q('SELECT id::text,name,status,trigger_type,trigger_config,entry_node_id,test_numbers,execution_count,published_version_id,whatsapp_config_id,user_id::text FROM flows WHERE account_id=$1 AND name LIKE \'F6%\' ORDER BY name', [side.accountId]);
  const nodesOf = async (id: string) => Object.fromEntries((await q('SELECT node_key,config FROM flow_nodes WHERE flow_id=$1', [id])).map((n) => [n.node_key, n.config]));
  const audits = async (side: TenantFixture) => q("SELECT action,resource_id,metadata,user_id::text FROM audit_logs WHERE account_id=$1 AND action IN ('flows.exported','flows.imported') ORDER BY created_at", [side.accountId]);
  const simple = (name = 'F6 one', settings: object = { text: 'Hello' }, type = 'send_message') => ({ format: 'bodhinox-flows', version: 1, flows: [{ name, channel: 'whatsapp', triggers: [{ type: 'keyword', settings: { keywords: ['x'] } }], entry: 'say',
    steps: [{ key: 'say', type, x: 0, y: 0, settings }], settings: {}, notes: [] }] });

  beforeAll(async () => { t = await createTenantPair({ label: 'a06file' }); }, 120_000);
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    const both = [[t.a.accountId, t.b.accountId]];
    await q("DELETE FROM flows WHERE account_id=ANY($1::uuid[]) AND name LIKE 'F6%'", both);
    await q("DELETE FROM audit_logs WHERE account_id=ANY($1::uuid[]) AND action LIKE 'flows.%'", both);
    // Every test starts with its ten calls.
    await q('DELETE FROM auth_rate_limits');
  });
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('moves two flows that start each other to another workspace, as drafts, with its own tags, fields, stages and templates', async () => {
    const [a, b] = [t.a, t.b];
    const tagA = await named('tags', a, 'F6 VIP', by(a)), tagB = await named('tags', b, 'F6 VIP', by(b));
    const onlyA = await named('tags', a, 'F6 only here', by(a)), twice = await named('tags', a, 'F6 twice', by(a));
    await named('tags', b, 'F6 twice', by(b)); await named('tags', b, 'F6 twice', by(b));
    const fieldA = await named('custom_fields', a, 'F6 Größe | {x}', by(a), 'field_name'), fieldB = await named('custom_fields', b, 'F6 Größe | {x}', by(b), 'field_name');
    const pipeA = await named('pipelines', a, 'F6 Sales', by(a)), pipeB = await named('pipelines', b, 'F6 Sales', by(b)), otherB = await named('pipelines', b, 'F6 Other', by(b));
    const stageA = await named('pipeline_stages', a, 'F6 Won', { pipeline_id: pipeA }), stageB = await named('pipeline_stages', b, 'F6 Won', { pipeline_id: pipeB });
    await named('pipeline_stages', b, 'F6 Won', { pipeline_id: otherB });
    const teamA = await named('teams', a, 'F6 Service', {}), teamB = await named('teams', b, 'F6 Service', {}), goneA = await named('teams', a, 'F6 Only in A', {});
    const second = await flow(a, 'F6 second', [['go', 'connect_flow', { flow_id: '' }]]);
    const first = await flow(a, 'F6 first', [
      ['start', 'start', { next_node_key: 'say' }],
      ['say', 'send_message', { text: `Hi {{custom.${fieldA}|you}}`, next_node_key: 'do' }],
      ['do', 'actions', { actions: [{ type: 'add_tag', tag_id: tagA }, { type: 'add_tag', tag_id: onlyA }, { type: 'remove_tag', tag_id: twice }, { type: 'create_deal', pipeline_id: pipeA, stage_id: stageA, title: 'T' }, { type: 'start_flow', flow_id: second },
        { type: 'create_ticket', subject: 'Repair', priority: 'high', team_id: teamA }, { type: 'create_ticket', subject: 'Repair', priority: 'low', team_id: goneA }], next_node_key: 'who' }],
      ['who', 'assign_agent', { mode: 'specific', agent_id: a.users.agent.userId, next_node_key: '' }],
    ], { status: 'active', numbers: ['919999999999'] });
    await q("UPDATE flow_nodes SET config=jsonb_build_object('flow_id',$2::text) WHERE flow_id=$1", [second, first]);

    const saved = await save([first, second.toUpperCase(), first]);
    expect(saved.status).toBe(200);
    expect(saved.headers.get('content-disposition')).toContain('attachment');
    const text = JSON.stringify(saved.body);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    for (const never of ['919999999999', a.users.agent.email, a.accountId]) expect(text).not.toContain(never);
    expect((saved.body as File).flows.map((f) => f.name)).toEqual(['F6 first', 'F6 second']);
    expect(await audits(a)).toEqual([{ action: 'flows.exported', resource_id: a.accountId, metadata: { flows: 2, flow_ids: [first, second] }, user_id: a.users.admin.userId }]);

    const loaded = await load(saved.body);
    expect(loaded.status).toBe(201);
    const flows = loaded.body.flows as ImportedFlow[];
    expect(flows[0].missing.map((m) => [m.step, m.field, m.kind, m.name, m.reason])).toEqual([
      ['do', 'actions.1.tag_id', 'tag', 'F6 only here', 'no_match'], ['do', 'actions.2.tag_id', 'tag', 'F6 twice', 'several_matches'], ['do', 'actions.6.team_id', 'team', 'F6 Only in A', 'no_match'], ['who', 'agent_id', 'member', null, 'left_out']]);
    expect(flows[1]).toMatchObject({ name: 'F6 second', channel: 'whatsapp', missing: [] });
    const rows = await flowsOf(b);
    expect(rows).toMatchObject([{ id: flows[0].id, name: 'F6 first', status: 'draft', entry_node_id: 'start', trigger_config: { keywords: ['hi'] }, test_numbers: [], execution_count: 0, published_version_id: null, user_id: b.users.agent.userId }, { id: flows[1].id, status: 'draft' }]);
    const nodes = await nodesOf(flows[0].id);
    expect(nodes.say).toEqual({ text: `Hi {{custom.${fieldB}|you}}`, next_node_key: 'do' });
    expect(nodes.do.actions).toEqual([{ type: 'add_tag', tag_id: tagB }, { type: 'add_tag', tag_id: '' }, { type: 'remove_tag', tag_id: '' }, { type: 'create_deal', pipeline_id: pipeB, stage_id: stageB, title: 'T' }, { type: 'start_flow', flow_id: flows[1].id },
      { type: 'create_ticket', subject: 'Repair', priority: 'high', team_id: teamB }, { type: 'create_ticket', subject: 'Repair', priority: 'low' }]);
    expect(await nodesOf(flows[1].id)).toEqual({ go: { flow_id: flows[0].id } });
    expect(await audits(b)).toMatchObject([{ action: 'flows.imported', metadata: { flows: 2, flow_ids: flows.map((f) => f.id) }, user_id: b.users.agent.userId }]);
    // The workspace it came from is as before.
    expect(await flowsOf(a)).toMatchObject([{ id: first, status: 'active' }, { id: second }]);
  });

  it('gives an SMS step the copy of the template it finds, and leaves both SMS settings empty without one', async () => {
    const [a, b] = [t.a, t.b];
    const template = async (side: TenantFixture, body: string) => named('sms_templates', side, 'F6 offer', { body, variables: '[]', dlt_template_id: '1107160000000000001', category: 'service_implicit',
      sender_id: await named('sms_senders', side, 'SSIXTY', { '"use"': 'service' }, 'header') });
    const config = { values: { a: { type: 'static', value: 'x' } }, next_node_key: '' };
    const sms = { ref: 'sms_template', name: 'F6 offer' };
    const file = simple('F6 sms', { ...config, sms_template_id: sms }, 'send_sms');
    file.flows[0].steps.push({ key: 'tpl', type: 'send_template', x: 0, y: 0, settings: { template_name: { ref: 'template', name: 'f6_none' }, fallback_rule: { steps: [{ channel: 'sms', template_id: sms, values: {} }] } } });
    const none = await load(file);
    expect(none.body.flows[0].missing.map((m: { field: string }) => m.field)).toEqual(['sms_template_id', 'template_name', 'fallback_rule.steps.0.template_id']);
    expect(await nodesOf(none.body.flows[0].id)).toEqual({ say: { ...config, sms_template_id: '', to_fill: { sms_template_id: true } }, tpl: { template_name: '', fallback_rule: { steps: [{ channel: 'sms', template_id: '', values: {} }] }, to_fill: { template_name: true, 'fallback_rule.steps.0.template_id': true } } });
    const mine = await template(b, 'Text of B');
    await template(a, 'Text of A');
    file.flows[0].name = 'F6 sms again';
    const found = await load(file);
    expect((await nodesOf(found.body.flows[0].id)).say).toMatchObject({ sms_template_id: mine, template: { name: 'F6 offer', body: 'Text of B' } });
  });

  it('looks up the workspace fields in a text here: one that is missing or secret keeps the flow from going live', async () => {
    await q(`INSERT INTO workspace_attributes(account_id,key,value,value_encrypted,is_secret) VALUES($1,'f6_phone','080',NULL,false),($1,'f6_secret',NULL,'x',true)`, [t.b.accountId]);
    try {
      const text = '{{workspace.f6_phone}} {{workspace.f6_secret}} {{workspace.f6_none}}';
      const [out] = (await load(simple('F6 fields', { text }))).body.flows as ImportedFlow[];
      expect(out.missing.map((m) => [m.field, m.kind, m.name, m.reason])).toEqual([['text', 'workspace_field', 'f6_secret', 'no_match'], ['text', 'workspace_field', 'f6_none', 'no_match']]);
      expect((await nodesOf(out.id)).say).toEqual({ text, to_fill: { text: true } });
    } finally { await q("DELETE FROM workspace_attributes WHERE account_id=$1 AND key LIKE 'f6%'", [t.b.accountId]); }
  });

  it("saves nothing when one flow is another workspace's, and reads no id of another workspace from a file", async () => {
    const mine = await flow(t.a, 'F6 mine', [['say', 'send_message', { text: 'x' }]]), theirs = await flow(t.b, 'F6 theirs', [['say', 'send_message', { text: 'secret of B' }]]);
    for (const ids of [[theirs], [mine, theirs], ['00000000-0000-4000-8000-000000000000']]) expect(await save(ids)).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
    expect(await audits(t.a)).toEqual([]);
    const tag = await named('tags', t.b, 'F6 theirs', by(t.b));
    const out = await load(simple('F6 typed', { mode: 'add', tag_id: tag }, 'set_tag'), t.a.users.agent);
    expect((await nodesOf(out.body.flows[0].id)).say).toEqual({ mode: 'add', tag_id: '', to_fill: { tag_id: true } });
    // Nor by the name of a thing that is only there.
    expect((await load(simple('F6 named', { mode: 'add', tag_id: { ref: 'tag', name: 'F6 theirs' } }, 'set_tag'), t.a.users.agent)).body.flows[0].missing).toMatchObject([{ reason: 'no_match' }]);
  });

  it('asks for the role, the switch, the origin and at most ten an hour', async () => {
    const id = await flow(t.a, 'F6 mine', [['say', 'send_message', { text: 'x' }]]);
    expect((await save([id], t.a.users.agent)).status).toBe(403);
    expect((await load(simple(), t.b.users.viewer)).status).toBe(403);
    vi.stubEnv('FLOW_FILES_ENABLED', 'TRUE');
    expect(await save([id])).toMatchObject({ status: 404, body: { code: 'not_available' } });
    expect(await load(simple())).toMatchObject({ status: 404, body: { code: 'not_available' } });
    vi.stubEnv('FLOW_FILES_ENABLED', 'true');
    for (const path of ['/api/flows/export', '/api/flows/import']) for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }])
      expect((await proxy(new NextRequest(await signedRequest(t.a.users.admin, 'POST', path, {}, options)))).status, path).toBe(403);
    expect(await flowsOf(t.b)).toEqual([]);
    for (let i = 0; i < 10; i++) expect((await save([id])).status).toBe(200);
    expect((await save([id])).status).toBe(429);
    for (let i = 0; i < 10; i++) expect((await load({})).status).toBe(400);
    expect((await load(simple())).status).toBe(429);
  });

  it('refuses wrong requests with their code, and makes nothing', async () => {
    for (const ids of [undefined, [], 'x', [1], ['x']]) expect(await save(ids)).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(await save(Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`))).toMatchObject({ status: 400, body: { code: 'too_many_flows', max: 50 } });
    const long = await flow(t.a, 'F6 long', Array.from({ length: 201 }, (_, i): Step => [`k${i}`, 'end', {}]));
    expect(await save([long])).toMatchObject({ status: 400, body: { code: 'too_many_steps', flow: 'F6 long', max: 200 } });
    const huge = await flow(t.a, 'F6 huge', [['say', 'send_message', { text: 'é'.repeat(1_100_000) }]]);
    expect(await save([huge])).toMatchObject({ status: 413, body: { code: 'file_too_large', max_bytes: FLOW_FILE_LIMITS.bytes } });

    expect(await load(simple('F6 big', { text: 'x'.repeat(FLOW_FILE_LIMITS.bytes) }))).toMatchObject({ status: 413, body: { code: 'file_too_large' } });
    const raw = async (body: string) => { const request = await signedRequest(t.b.users.agent, 'POST', '/api/flows/import', {}); return answer(await callRoute(postImport, new Request(request.url, { method: 'POST', headers: request.headers, body }))); };
    expect(await raw('{"format":')).toMatchObject({ status: 400, body: { code: 'invalid_file' } });
    expect(await raw(`${'['.repeat(500_000)}${']'.repeat(500_000)}`)).toMatchObject({ status: 400, body: { code: 'invalid_file' } });
    const two = simple('F6 good');
    two.flows.push({ ...simple('F6 bad').flows[0], steps: [{ key: 'say', type: 'send_fax', x: 0, y: 0, settings: {} }] });
    expect(await load(two)).toMatchObject({ status: 400, body: { code: 'unknown_step', flow: 'F6 bad', step_type: 'send_fax' } });
    expect(await load({ ...simple(), version: 2 })).toMatchObject({ status: 400, body: { code: 'unsupported_version', supported: 1 } });
    vi.stubEnv('WEBCHAT_FLOWS_ENABLED', '');
    expect(await load({ ...simple(), flows: [{ ...simple().flows[0], channel: 'webchat' }] })).toMatchObject({ status: 409, body: { code: 'channel_not_available', channel: 'webchat' } });
    expect(await flowsOf(t.b)).toEqual([]);
    expect(await audits(t.b)).toEqual([]);
  });

  it('makes one set for a double click, and a numbered one after a minute', async () => {
    const both = await Promise.all([load(simple()), load(simple())]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = both.find((r) => r.status === 409)!.body;
    expect(refused).toMatchObject({ code: 'already_loaded' });
    expect(refused.retry_after_seconds).toBeGreaterThan(0);
    expect(refused.retry_after_seconds).toBeLessThanOrEqual(60);
    expect((await load(simple(), t.b.users.admin)).status).toBe(409);
    // Another workspace may load it, and so may this one later; nothing is overwritten.
    expect((await load(simple(), t.a.users.agent)).status).toBe(201);
    await q("UPDATE flows SET created_at=created_at-interval '61 seconds' WHERE account_id=$1 AND name='F6 one'", [t.b.accountId]);
    expect((await load(simple())).body.flows[0].name).toBe('F6 one (2)');
    expect((await flowsOf(t.b)).map((f) => f.name)).toEqual(['F6 one', 'F6 one (2)']);
  });

  it('a fault in the middle leaves no flow, no step and no entry behind, and the file can be loaded at once', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await q(`CREATE FUNCTION f6_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.config->>'text'='F6 fault' THEN RAISE EXCEPTION 'fault with F6 content'; END IF; RETURN NEW; END $$`);
    await q('CREATE TRIGGER f6_fault BEFORE INSERT ON flow_nodes FOR EACH ROW EXECUTE FUNCTION f6_fault()');
    const file = simple('F6 one');
    file.flows.push(simple('F6 two', { text: 'F6 fault' }).flows[0]);
    try {
      const out = await load(file);
      expect(out).toMatchObject({ status: 500, body: { error: 'Internal server error' } });
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/F6/);
      expect([await flowsOf(t.b), await audits(t.b)]).toEqual([[], []]);
    } finally { await q('DROP TRIGGER f6_fault ON flow_nodes'); await q('DROP FUNCTION f6_fault()'); }
    expect((await load(file)).status).toBe(201);
  });

  it('loads 50 flows with 200 steps', async () => {
    const file = { ...simple(), flows: Array.from({ length: 50 }, (_, i) => ({ ...simple(`F6 many ${i}`).flows[0], steps: Array.from({ length: 200 }, (_, k) => ({ key: `k${k}`, type: 'end', x: 0, y: 0, settings: {} })) })) };
    const out = await load(file);
    expect([out.status, out.body.flows?.length]).toEqual([201, 50]);
    expect((await q("SELECT count(*)::int AS n FROM flow_nodes n JOIN flows f ON f.id=n.flow_id WHERE f.account_id=$1 AND f.name LIKE 'F6%'", [t.b.accountId]))[0].n).toBe(10_000);
  });

  it('a step that names a secret workspace value needs an admin; the value itself is never taken', async () => {
    await q("INSERT INTO workspace_attributes(account_id,key,value_encrypted,is_secret) VALUES($1,'f6_key','x',true) ON CONFLICT DO NOTHING", [t.b.accountId]);
    const file = simple('F6 api', { method: 'POST', url: 'https://api.example/x', headers: [{ key: 'Authorization', value: 'Bearer {{workspace.f6_key}}' }] }, 'api_request');
    expect(await load(file)).toMatchObject({ status: 403, body: { code: 'secret_needs_admin', flow: 'F6 api' } });
    const out = await load(file, t.b.users.admin);
    expect(out.body.flows[0].missing).toMatchObject([{ field: 'headers.0.value', kind: 'value', reason: 'left_out' }]);
    expect(JSON.stringify(await nodesOf(out.body.flows[0].id))).not.toContain('f6_key');
  });

  it('a step that makes discount codes needs an admin, with a custom role one of the shop (backlog 341)', async () => {
    const file = (name: string) => simple(name, { actions: [{ type: 'create_discount_code', percent: 10, hours: 24, var_key: 'code' }] }, 'actions');
    expect(await load(file('F6 code'))).toMatchObject({ status: 403, body: { code: 'discount_code_needs_admin', flow: 'F6 code' } });
    const role = (shop: 'viewer' | 'admin'): AccountContext => ({ db: null as never, userId: t.b.users.admin.userId, accountId: t.b.accountId, role: 'admin', account: { id: t.b.accountId, name: '' },
      customRole: { id: 'r', name: 'r', baseRole: 'admin', access: { automation: 'admin', shop }, restricted: [] } as CustomRole });
    await expect(importFlows(role('viewer'), file('F6 code 1'))).rejects.toMatchObject({ code: 'discount_code_needs_admin' });
    expect((await importFlows(role('admin'), file('F6 code 2')))[0].missing).toEqual([]);
    expect((await load(file('F6 code 3'), t.b.users.admin)).status).toBe(201);
  });

  it('a custom role finds and names nothing in a part of the app it cannot see', async () => {
    const tag = await named('tags', t.b, 'F6 hidden', by(t.b));
    const role = (contacts: 'none' | 'viewer'): AccountContext => ({ db: null as never, userId: t.b.users.admin.userId, accountId: t.b.accountId, role: 'admin', account: { id: t.b.accountId, name: '' },
      customRole: { id: 'r', name: 'r', baseRole: 'admin', access: { automation: 'admin', contacts }, restricted: [] } as CustomRole });
    const file = (name: string) => simple(name, { mode: 'add', tag_id: { ref: 'tag', name: 'F6 hidden' } }, 'set_tag');
    expect((await importFlows(role('none'), file('F6 r1')))[0].missing).toMatchObject([{ kind: 'tag', reason: 'no_match' }]);
    const [seen] = await importFlows(role('viewer'), file('F6 r2'));
    expect(seen.missing).toEqual([]);
    expect((await nodesOf(seen.id)).say.tag_id).toBe(tag);
    expect(await exportFlows(role('viewer'), { flow_ids: [seen.id] })).toContain('F6 hidden');
    expect(await exportFlows(role('none'), { flow_ids: [seen.id] })).not.toContain('F6 hidden');
  });

  it('writes a legacy flow of both channels as a WhatsApp flow', async () => {
    const id = await flow(t.a, 'F6 any', [['say', 'send_message', { text: 'x' }]], { scope: 'any' });
    const { body } = await save([id]);
    expect(body.flows[0].channel).toBe('whatsapp');
    expect((await load(body)).status).toBe(201);
  });

  /** A call of a route of one flow, as the editor or the phone app makes it. */
  const call = async (route: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>, method: string, path: string, id: string, body: unknown, user: FixtureUser = t.b.users.agent) =>
    answer(await callRoute(route as never, await signedRequest(user, method, `/api/flows/${id}${path}`, body), { id }));
  const put = (id: string, body: unknown, user?: FixtureUser) => call(putFlow as never, 'PUT', '', id, body, user);
  const activate = (id: string, body: object = { status: 'active' }) => call(postActivate as never, 'POST', '/activate', id, body, t.b.users.admin);
  const toFill = (issues: { code?: string; scope: string; node_key?: string; field?: string }[]) => issues.filter((i) => i.code === 'toFill').map((i) => `${i.node_key ?? i.scope} ${i.field}`);

  it('finds every kind of thing by its name, only while it can still be chosen', async () => {
    const ids = async (side: TenantFixture, sku: string) => {
      const [config] = await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$3,'x','connected') RETURNING id::text", [side.accountId, side.users.owner.userId, `f6-${side.accountId.slice(0, 13)}`]);
      const catalog = await named('whatsapp_catalogs', side, String(parseInt(side.accountId.slice(0, 8), 16) + 1_000_000), { whatsapp_config_id: config.id }, 'catalog_id');
      await named('products', side, 'F6 Mug', { catalog_row_id: catalog, retailer_id: sku });
      await q("INSERT INTO workspace_attributes(account_id,key,value) VALUES($1,'f6_open','v') ON CONFLICT DO NOTHING", [side.accountId]);
      await named('message_templates', side, 'f6_offer', { ...by(side), body_text: 'T', category: 'Marketing' });
      return {
        segment: await named('segments', side, 'F6 Segment', { ...by(side), filter: '{}' }), sequence: await named('sequences', side, 'F6 Sequence', { channel: 'whatsapp' }), conversion: await named('conversion_event_types', side, 'F6 Conversion'),
        form: await named('whatsapp_forms', side, 'F6 Form', { ...by(side), category: 'OTHER', definition: '{}' }), service: await named('appointment_services', side, 'F6 Service', { mode: 'online', duration_minutes: 30 }),
        location: await named('appointment_locations', side, 'F6 Location', { timezone: 'UTC' }), product: sku, workspace_field: 'f6_open', template: 'f6_offer',
      };
    };
    const steps = (x: Awaited<ReturnType<typeof ids>>): Step[] => [
      ['seg', 'condition', { subject: 'segment', subject_key: x.segment }], ['wf', 'condition', { subject: 'workspace_field', subject_key: x.workspace_field }], ['act', 'actions', { actions: [{ type: 'subscribe_sequence', sequence_id: x.sequence }, { type: 'log_conversion', event_type_id: x.conversion }] }],
      ['form', 'send_form', { form_id: x.form }], ['book', 'book_appointment', { service_ids: [x.service], location_id: x.location }], ['mug', 'send_product', { product_retailer_id: x.product }], ['tpl', 'send_template', { template_name: x.template }],
    ];
    const mine = await ids(t.a, 'SKU-A'), theirs = await ids(t.b, 'SKU-B');
    const file = await save([await flow(t.a, 'F6 kinds', steps(mine))]);
    expect(file.status).toBe(200);
    const found = await load(file.body);
    expect(found.body.flows[0].missing).toEqual([]);
    expect(await nodesOf(found.body.flows[0].id)).toEqual(Object.fromEntries(steps(theirs).map(([key, , config]) => [key, config])));
    // Archived, hidden or secret: nothing to choose, so every field is open.
    for (const table of ['segments', 'conversion_event_types', 'appointment_services', 'appointment_locations', 'message_templates']) await q(`UPDATE ${table} SET archived_at=now() WHERE account_id=$1`, [t.b.accountId]);
    await q("UPDATE sequences SET status='archived' WHERE account_id=$1", [t.b.accountId]);
    await q('UPDATE products SET is_hidden=true WHERE account_id=$1', [t.b.accountId]);
    await q('DELETE FROM whatsapp_forms WHERE account_id=$1', [t.b.accountId]);
    await q("UPDATE workspace_attributes SET is_secret=true, value=NULL, value_encrypted='x' WHERE account_id=$1 AND key='f6_open'", [t.b.accountId]);
    file.body.flows[0].name = 'F6 kinds again';
    const none = await load(file.body);
    expect(none.body.flows[0].missing.map((m: { field: string; kind: string; reason: string }) => `${m.field} ${m.kind} ${m.reason}`)).toEqual(['subject_key segment no_match', 'subject_key workspace_field no_match', 'actions.0.sequence_id sequence no_match', 'actions.1.event_type_id conversion no_match',
      'form_id form no_match', 'service_ids service no_match', 'location_id location no_match', 'product_retailer_id product no_match', 'template_name template no_match']);
    expect(toFill((await activate(none.body.flows[0].id)).body.issues)).toHaveLength(9);
  });

  it('starts a flow on a date only from a date field, as nothing else ever starts it', async () => {
    vi.stubEnv('RULES_INTO_FLOWS_ENABLED', 'true');
    const field = (side: TenantFixture, type: string) => named('custom_fields', side, 'F6 Birthday', { ...by(side), field_type: type }, 'field_name');
    const file = await save([await flow(t.a, 'F6 birthday', [['e', 'end', {}]], { trigger: 'contact_date', config: { field_id: await field(t.a, 'date') } })]);
    const other = await field(t.b, 'text');
    expect((await load(file.body)).body.flows[0].missing).toMatchObject([{ trigger: 'contact_date', field: 'field_id', kind: 'field', name: 'F6 Birthday', reason: 'no_match' }]);
    await q("UPDATE custom_fields SET field_name='F6 Text' WHERE id=$1", [other]);
    const date = await field(t.b, 'date');
    file.body.flows[0].name = 'F6 birthday again';
    const found = await load(file.body);
    expect(found.body.flows[0].missing).toEqual([]);
    expect((await q('SELECT trigger_config FROM flows WHERE id=$1', [found.body.flows[0].id]))[0].trigger_config).toMatchObject({ field_id: date });
  });

  it('does not go live before every open field is filled in or confirmed, whatever the editor knows and the switch says', async () => {
    const file = { ...simple('F6 open', { note: 'N', assign_to: { left_out: 'member' } }, 'handoff'), flows: [{ ...simple('F6 open').flows[0], entry: 'tag', number: { left_out: 'number' }, triggers: [{ type: 'keyword', settings: { keywords: ['x'], match_type: { left_out: 'value' } } }], steps: [
      { key: 'tag', type: 'set_tag', x: 0, y: 0, settings: { mode: 'add', tag_id: { ref: 'tag', name: 'F6 none' }, next_node_key: 'who' } }, { key: 'who', type: 'handoff', x: 0, y: 0, settings: { note: 'N', assign_to: { left_out: 'member' } } }] }] };
    const id = (await load(file)).body.flows[0].id as string;
    vi.stubEnv('FLOW_FILES_ENABLED', '');
    const all = ['trigger trigger_config.match_type', 'flow number', 'tag tag_id', 'who assign_to'];
    const refused = await activate(id);
    expect([refused.status, toFill(refused.body.issues)]).toEqual([422, all]);
    // An editor that knows nothing of the marks: it sends its own idea of the whole draft.
    const nodes = (tag_id = '', who: object = {}) => [{ node_key: 'tag', node_type: 'set_tag', config: { mode: 'add', tag_id, next_node_key: 'who' } }, { node_key: 'who', node_type: 'handoff', config: { note: 'N', ...who } }];
    const old = { trigger_type: 'keyword', trigger_config: { keywords: ['x', 'y'] }, extra_triggers: [], fallback_policy: { on_unknown_reply: 'ignore' }, entry_node_id: 'tag' };
    expect((await put(id, { ...old, nodes: nodes() })).status).toBe(200);
    expect(toFill((await activate(id)).body.issues)).toEqual(all);
    // Nor may it test the draft with a number, which runs it.
    const tested = await put(id, { ...old, nodes: nodes(), test_numbers: ['919999999999'] });
    expect([tested.status, toFill(tested.body.issues)]).toEqual([422, all]);
    // Duplicated, copied to the other channel and saved to a file, it is still open.
    const copies = [await call(postDuplicate as never, 'POST', '/duplicate', id, {}), await call(postDuplicate as never, 'POST', '/duplicate', id, { channel_scope: 'instagram' })];
    expect(copies.map((c) => c.status)).toEqual([201, 201]);
    expect(toFill((await activate(copies[0].body.flow.id)).body.issues)).toEqual(all);
    expect((await q('SELECT trigger_config FROM flows WHERE id=$1', [copies[1].body.flow.id]))[0].trigger_config.to_fill).toEqual({ match_type: true });
    expect((await nodesOf(copies[1].body.flow.id)).who.to_fill).toEqual({ assign_to: true });
    vi.stubEnv('FLOW_FILES_ENABLED', 'true');
    const again = await load((await save([id], t.b.users.admin)).body, t.a.users.agent);
    expect(again.body.flows[0].missing.map((m: { field: string }) => m.field).sort()).toEqual(['assign_to', 'match_type', 'number', 'tag_id']);

    // A tag is chosen, the member may stay empty, the match type is chosen, and every number may start it.
    const tag = await named('tags', t.b, 'F6 chosen', by(t.b));
    const saved = await put(id, { ...old, trigger_config: { keywords: ['x'], match_type: 'word' }, nodes: nodes(tag, { to_fill: { assign_to: false } }) });
    expect(saved.status).toBe(200);
    expect(await nodesOf(id)).toEqual({ tag: nodes(tag)[0].config, who: { note: 'N' } });
    expect(toFill((await activate(id)).body.issues)).toEqual(['flow number']);
    expect((await call(putNumber as never, 'PUT', '/number', id, { whatsapp_config_id: null })).status).toBe(200);
    // The open editor still has the old marks and saves again.
    expect((await put(id, { fallback_policy: { on_unknown_reply: 'ignore', to_fill: { number: true } }, nodes: nodes(tag, { to_fill: { assign_to: false } }) })).status).toBe(200);
    const live = await activate(id);
    expect([live.status, live.body.issues]).toEqual([200, undefined]);
    const [version] = await q('SELECT v.*, f.fallback_policy AS draft FROM flow_versions v JOIN flows f ON f.id=v.flow_id WHERE v.flow_id=$1', [id]);
    expect(JSON.stringify(version)).not.toContain('to_fill');
    expect(version.fallback_policy).toEqual({ on_unknown_reply: 'ignore' });
  });

  it('goes live at once after the number was chosen: the next save is no conflict and gives the hash the server has', async () => {
    const id = (await load({ ...simple('F6 number'), flows: [{ ...simple('F6 number').flows[0], number: { left_out: 'number' } }] })).body.flows[0].id as string;
    // As the editor reads it when it opens (draftMarker).
    const [opened] = await q('SELECT draft_saved_at,updated_at FROM flows WHERE id=$1', [id]);
    const base = new Date(opened.draft_saved_at ?? opened.updated_at).toISOString();
    expect((await call(putNumber as never, 'PUT', '/number', id, { whatsapp_config_id: null })).status).toBe(200);
    const saved = await put(id, { fallback_policy: {}, base_updated_at: base });
    expect(saved.status).toBe(200);
    expect((await activate(id, { status: 'active', draft_hash: saved.body.draft_hash })).status).toBe(200);
  });

  it("lets an agent save beside an admin's step with a secret value, and keeps its open field", async () => {
    await q("INSERT INTO workspace_attributes(account_id,key,value_encrypted,is_secret) VALUES($1,'f6_key','x',true) ON CONFLICT DO NOTHING", [t.b.accountId]);
    const config = { method: 'GET', url: 'https://api.example/x', headers: [{ key: 'Authorization', value: 'Bearer {{workspace.f6_key}}' }], body: '', fallback_next: '' };
    const id = (await load(simple('F6 api', { ...config, headers: [{ key: 'Authorization', value: { left_out: 'value' } }], body: { left_out: 'value' } }, 'api_request'), t.b.users.admin)).body.flows[0].id as string;
    const nodes = (more: object = {}) => [{ node_key: 'say', node_type: 'api_request', config: { ...config, ...more } }];
    expect((await put(id, { nodes: nodes() })).status).toBe(403);
    expect((await put(id, { nodes: nodes() }, t.b.users.admin)).status).toBe(200);
    expect((await put(id, { nodes: nodes() })).status).toBe(200);
    expect((await nodesOf(id)).say).toEqual({ ...config, to_fill: { body: true } });
    expect((await put(id, { nodes: nodes({ method: 'POST' }) })).status).toBe(403);
  });

  it('links a flow only to the one it started, not to another with its name', async () => {
    const outside = await flow(t.a, 'F6 same', [['e', 'end', {}]]), inside = await flow(t.a, 'F6 same', [['e', 'end', {}]]);
    const first = await flow(t.a, 'F6 starts', [['out', 'connect_flow', { flow_id: outside }], ['in', 'connect_flow', { flow_id: inside }]]);
    const out = await load((await save([first, inside])).body);
    expect(out.body.flows[0].missing).toMatchObject([{ step: 'out', field: 'flow_id', kind: 'flow', name: 'F6 same', reason: 'no_match' }]);
    expect(await nodesOf(out.body.flows[0].id)).toEqual({ out: { flow_id: '', to_fill: { flow_id: true } }, in: { flow_id: out.body.flows[1].id } });
  });

  it('keeps the order of the steps, and loads names and notes that were made to break it', async () => {
    const steps = ['z', 'a', 'm', 'b'].map((key) => ({ key, type: 'end', x: 0, y: 0, settings: {} }));
    const file = { ...simple(), flows: [{ ...simple(`F6 ${'x'.repeat(196)}\u{1f600}`).flows[0], steps: [...steps, { key: 't', type: 'send_message', x: 0, y: 0, settings: { text: '{{custom:a%00b}}' } }], notes: [{ text: `${'x'.repeat(999)}\u{1f600}`, x: 0, y: 0 }] }] };
    const out = await load(file);
    expect(out.status).toBe(201);
    expect((await q('SELECT node_key FROM flow_nodes WHERE flow_id=$1 ORDER BY created_at', [out.body.flows[0].id])).map((n) => n.node_key)).toEqual(['z', 'a', 'm', 'b', 't']);
  });

  it('never has half of a save in the file', async () => {
    const id = await flow(t.a, 'F6 old', [['say', 'send_message', { text: 'old' }]]);
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE flows SET name='F6 new' WHERE id=$1", [id]);
      const file = save([id]);
      expect(await Promise.race([file.then(() => 'answered'), new Promise((done) => setTimeout(() => done('waits'), 1500))])).toBe('waits');
      await client.query(`UPDATE flow_nodes SET config='{"text":"new"}' WHERE flow_id=$1`, [id]);
      await client.query('COMMIT');
      expect((await file).body.flows[0]).toMatchObject({ name: 'F6 new', steps: [{ settings: { text: 'new' } }] });
    } finally { client.release(); }
  });

  it.each([
    ['webchat', 'web_chat', { WEBCHAT_ENABLED: 'true', WEBCHAT_FLOWS_ENABLED: 'true' }, 'WEBCHAT_FLOWS_ENABLED'],
    ['messenger', 'messenger', { MESSENGER_ENABLED: 'true', MESSENGER_AUTOMATION_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET_PRIMARY: 'synthetic', MESSENGER_LOGIN_CONFIG_ID: '2', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'synthetic' }, 'MESSENGER_AUTOMATION_ENABLED'],
  ])('loads a %s flow only with the switches and a plan that has it, and saves it as one', async (channel, feature, env, flowSwitch) => {
    const file = (name: string) => ({ ...simple(name), flows: [{ ...simple(name).flows[0], channel }] });
    const plan = (on: boolean) => q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,$2,'{}','flows as a file','ops@bodhinox.test') ON CONFLICT(account_id) DO UPDATE SET features=EXCLUDED.features`, [t.b.accountId, JSON.stringify({ [feature]: on })]);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
      await plan(false);
      expect(await load(file('F6 web'))).toMatchObject({ status: 409, body: { code: 'channel_not_available', channel } });
      expect(await flowsOf(t.b)).toEqual([]);
      await plan(true);
      vi.stubEnv(flowSwitch, '');
      expect(await load(file('F6 web'))).toMatchObject({ status: 409, body: { code: 'channel_not_available', channel } });
      vi.stubEnv(flowSwitch, 'true');
      const loaded = await load(file('F6 web'));
      expect(loaded).toMatchObject({ status: 201, body: { flows: [{ channel }] } });
      expect((await save([loaded.body.flows[0].id], t.b.users.admin)).body.flows).toMatchObject([{ channel }]);
    } finally { await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [t.b.accountId]); }
  });
});
