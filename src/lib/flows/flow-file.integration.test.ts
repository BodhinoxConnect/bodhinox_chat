// A06 (127) on PostgreSQL: saving flows to a file in one workspace and loading it in another, through the real routes with sessions, CSRF
// and RLS. What each step and trigger puts into a file is in flow-file.test.ts.
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as postExport } from '@/app/api/flows/export/route';
import { POST as postImport } from '@/app/api/flows/import/route';
import type { AccountContext } from '@/lib/auth/account';
import type { CustomRole } from '@/lib/auth/custom-roles';
import { disconnectDatabases } from '@/lib/db/prisma';
import { proxy } from '@/proxy';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { exportFlows, importFlows, type ImportedFlow } from './flow-file';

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
    const second = await flow(a, 'F6 second', [['go', 'connect_flow', { flow_id: '' }]]);
    const first = await flow(a, 'F6 first', [
      ['start', 'start', { next_node_key: 'say' }],
      ['say', 'send_message', { text: `Hi {{custom.${fieldA}|you}}`, next_node_key: 'do' }],
      ['do', 'actions', { actions: [{ type: 'add_tag', tag_id: tagA }, { type: 'add_tag', tag_id: onlyA }, { type: 'remove_tag', tag_id: twice }, { type: 'create_deal', pipeline_id: pipeA, stage_id: stageA, title: 'T' }, { type: 'start_flow', flow_id: second }], next_node_key: 'who' }],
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
      ['do', 'actions.1.tag_id', 'tag', 'F6 only here', 'no_match'], ['do', 'actions.2.tag_id', 'tag', 'F6 twice', 'several_matches'], ['who', 'agent_id', 'member', null, 'left_out']]);
    expect(flows[1]).toMatchObject({ name: 'F6 second', channel: 'whatsapp', missing: [] });
    const rows = await flowsOf(b);
    expect(rows).toMatchObject([{ id: flows[0].id, name: 'F6 first', status: 'draft', entry_node_id: 'start', trigger_config: { keywords: ['hi'] }, test_numbers: [], execution_count: 0, published_version_id: null, user_id: b.users.agent.userId }, { id: flows[1].id, status: 'draft' }]);
    const nodes = await nodesOf(flows[0].id);
    expect(nodes.say).toEqual({ text: `Hi {{custom.${fieldB}|you}}`, next_node_key: 'do' });
    expect(nodes.do.actions).toEqual([{ type: 'add_tag', tag_id: tagB }, { type: 'add_tag', tag_id: '' }, { type: 'remove_tag', tag_id: '' }, { type: 'create_deal', pipeline_id: pipeB, stage_id: stageB, title: 'T' }, { type: 'start_flow', flow_id: flows[1].id }]);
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
    expect(await nodesOf(none.body.flows[0].id)).toEqual({ say: { ...config, sms_template_id: '' }, tpl: { template_name: '', fallback_rule: { steps: [{ channel: 'sms', template_id: '', values: {} }] } } });
    const mine = await template(b, 'Text of B');
    await template(a, 'Text of A');
    file.flows[0].name = 'F6 sms again';
    const found = await load(file);
    expect((await nodesOf(found.body.flows[0].id)).say).toMatchObject({ sms_template_id: mine, template: { name: 'F6 offer', body: 'Text of B' } });
  });

  it("saves nothing when one flow is another workspace's, and reads no id of another workspace from a file", async () => {
    const mine = await flow(t.a, 'F6 mine', [['say', 'send_message', { text: 'x' }]]), theirs = await flow(t.b, 'F6 theirs', [['say', 'send_message', { text: 'secret of B' }]]);
    for (const ids of [[theirs], [mine, theirs], ['00000000-0000-4000-8000-000000000000']]) expect(await save(ids)).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
    expect(await audits(t.a)).toEqual([]);
    const tag = await named('tags', t.b, 'F6 theirs', by(t.b));
    const out = await load(simple('F6 typed', { mode: 'add', tag_id: tag }, 'set_tag'), t.a.users.agent);
    expect((await nodesOf(out.body.flows[0].id)).say).toEqual({ mode: 'add', tag_id: '' });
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
    expect(await save([huge])).toMatchObject({ status: 413, body: { code: 'file_too_large', max_bytes: 2 * 1024 * 1024 } });

    expect(await load(simple('F6 big', { text: 'x'.repeat(2 * 1024 * 1024) }))).toMatchObject({ status: 413, body: { code: 'file_too_large' } });
    const raw = async (body: string) => { const request = await signedRequest(t.b.users.agent, 'POST', '/api/flows/import', {}); return answer(await callRoute(postImport, new Request(request.url, { method: 'POST', headers: request.headers, body }))); };
    expect(await raw('{"format":')).toMatchObject({ status: 400, body: { code: 'invalid_file' } });
    expect(await raw(`${'['.repeat(900_000)}${']'.repeat(900_000)}`)).toMatchObject({ status: 400, body: { code: 'invalid_file' } });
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
});
