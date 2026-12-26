// ca3-b: a customer asks for a phone number, sets it up and gives it back, through the real routes, sessions and roles on PostgreSQL. The
// steps between are done with the staff and worker roles, as we do them. The monthly price of 5000 paise is invented.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { rateLimitStorageKey, type RateLimitOptions } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type SignedRequestOptions } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q, setUpVoice, type VoiceTenant } from '@/test/tenancy/voice';
import type { VoiceLineRequestView } from './line-requests';
import { listVoiceLines, setVoiceLineRelease, updateVoiceLine, type VoiceLinesPage, type VoiceLineView } from './settings';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  // Only the count of new staff phones is real.
  checkRateLimit: async (key: string, rule: RateLimitOptions) => key.startsWith('voice:forward-number:')
    ? (await original<typeof import('@/lib/rate-limit')>()).checkRateLimit(key, rule) : { success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 },
}));

const RENT = 5000, STAFF = `lines-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const WANT = { label: 'Front desk', legal_name: 'Asha Traders Private Limited', document_type: 'gst', area: '022', emergency_ack: true, not_regulated: true };
const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('');
const SUBACCOUNT = `SUB${digits(12)}`, COMPLIANCE = randomUUID(), REFERENCE = `REF-${digits(8)}`;
const DAY = 86_400_000;
/** A day in India, counted from today. */
const day = (offset: number) => new Date(Date.now() + 5.5 * 3_600_000 + offset * DAY).toISOString().slice(0, 10);
const FILES = {
  lines: () => import('@/app/api/voice/lines/route'), line: () => import('@/app/api/voice/lines/[id]/route'), release: () => import('@/app/api/voice/lines/[id]/release/route'),
  requests: () => import('@/app/api/voice/lines/requests/route'), request: () => import('@/app/api/voice/lines/requests/[id]/route'),
};

describe.skipIf(!fixtureDatabaseUrls())('phone numbers for other workspaces, the customer side, on PostgreSQL (ca3-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const logged: string[] = [];
  /** Every answer of the test, for what must never be in one. */
  const answers: string[] = [];

  async function ask(user: FixtureUser, file: keyof typeof FILES, method: string, body?: unknown, id?: string, options?: SignedRequestOptions) {
    const path = { lines: '', line: `/${id}`, release: `/${id}/release`, requests: '/requests', request: `/requests/${id}` }[file];
    const request = await signedRequest(user, method, `/api/voice/lines${path}`, body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await FILES[file]() as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request, id ? { id } : {});
    const text = await response.text();
    answers.push(text);
    const json = JSON.parse(text) as { code?: string; line: VoiceLineView; request: VoiceLineRequestView };
    return { status: response.status, code: json.code, json };
  }
  const page = async (user = a.users.admin) => (await ask(user, 'lines', 'GET')).json as unknown as VoiceLinesPage & { request: VoiceLineRequestView | null };
  const want = (user = a.users.admin, change: object = {}) => ask(user, 'requests', 'POST', { ...WANT, ...change });
  const cancel = (id: string, user = a.users.admin) => ask(user, 'request', 'DELETE', undefined, id);
  const change = (body: object, id = a.lineId, user = a.users.admin) => ask(user, 'line', 'PATCH', body, id);
  const giveBack = (body: object, id = a.lineId, user = a.users.owner) => ask(user, 'release', 'POST', body, id);
  const staff = (id: string, status: string, code: string | null = null) => q('SELECT crm_platform_voice_line_request_set($1, $2, $3, $4, $5)', [id, status, code, STAFF, REASON]);
  const worker = (t: VoiceTenant, sql: string, args: unknown[]) => withTenant({ accountId: t.accountId }, (tx) => tx.$executeRawUnsafe(sql, ...args), getWorkerPrisma());
  const audits = async (t = a) => (await q<{ action: string; user_id: string; resource_id: string; metadata: unknown }>(
    "SELECT action, user_id::text, resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.line.%' ORDER BY created_at, id", [t.accountId]));
  const rows = (t: VoiceTenant) => q('SELECT to_jsonb(l) AS line, (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM voice_line_requests r WHERE r.account_id = l.account_id) AS requests FROM voice_lines l WHERE l.account_id = $1 ORDER BY l.id', [t.accountId]);
  const terms = (features: object, limits: object) => q('UPDATE account_entitlement_overrides SET features = $2::jsonb, limits = $3::jsonb WHERE account_id = $1', [a.accountId, JSON.stringify(features), JSON.stringify(limits)]);

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicelines' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.accountId, SUBACCOUNT, COMPLIANCE, STAFF, REASON]);
    await q("SELECT crm_platform_voice_declaration_set($1, '2026-01-05', $2, false, $3, $4, true)", [a.lineId, REFERENCE, STAFF, REASON]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
    const both = [[a.accountId, b.accountId]];
    await q('DELETE FROM voice_line_requests WHERE account_id = ANY($1::uuid[])', both);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action LIKE 'voice.line%'", both);
    await q('DELETE FROM role_permission_restrictions WHERE account_id = ANY($1::uuid[])', both);
    await q('DELETE FROM voice_lines WHERE account_id = ANY($1::uuid[]) AND id <> ALL($2::uuid[])', [both[0], [a.lineId, b.lineId]]);
    // Without a workspace role the trigger on the wish to give back refuses the owner of the tables too.
    for (const t of [a, b]) await withTenantOwner(t, `UPDATE voice_lines SET label = 'Front desk', status = 'active', agent_id = '${t.agentId}', fallback = 'message', forward_number = NULL,
      forward_allowed_number = NULL, release_requested_at = NULL, release_requested_by = NULL, rent_paid_to = NULL, deleted_at = NULL, provider_released_at = NULL WHERE id = '${t.lineId}'`);
    await terms({ voice_agent: true }, {});
    await q('DELETE FROM auth_rate_limits WHERE key = ANY($1::text[])', [[a, b].map((t) => rateLimitStorageKey(`voice:forward-number:${t.accountId}`, 3_600_000))]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  /** One statement of the worker, who may write every column of a line. */
  const withTenantOwner = (t: VoiceTenant, sql: string) => worker(t, sql, []);

  it('with the switch off nothing is new: the old answers have their old fields, new fields are refused, new routes are not there', async () => {
    await worker(a, "UPDATE voice_lines SET fallback = 'forward', forward_number = '919876543210', rent_paid_to = '2026-01-01' WHERE id = $1::uuid", [a.lineId]);
    const { id } = (await want()).json.request;
    const before = await rows(a);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    const line = { id: a.lineId, label: 'Front desk', phone_number: a.number, status: 'active', agent: { id: a.agentId, name: 'Phone agent' }, agent_answers: true };
    expect(await page()).toEqual({ lines: [line], agents: [{ id: a.agentId, name: 'Phone agent' }] });
    for (const body of [{ fallback: 'message' }, { label: 'x', forward_number: null }]) expect(await change(body)).toMatchObject({ status: 400, code: 'invalid' });
    for (const answer of [await want(), await cancel(id), await giveBack({ last4: a.number.slice(-4) }), await giveBack({ cancel: true })]) expect(answer).toMatchObject({ status: 404, code: 'not_found' });
    expect(await rows(a)).toEqual(before);
    expect((await change({ label: 'Shop' })).json).toEqual({ line: { ...line, label: 'Shop' } });
    expect((await rows(a))[0].line).toMatchObject({ label: 'Shop', fallback: 'forward', forward_number: '919876543210' });
    expect((await audits()).at(-1)).toMatchObject({ action: 'voice.line.updated', metadata: { fields: ['label'], agent_id: a.agentId } });
  });

  it('an admin asks for a number and follows it; one request is open at a time, also when two come at once', async () => {
    const sent = await Promise.all([want(), want(a.users.owner), want()]);
    expect(sent.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(sent.filter((r) => r.status === 409).map((r) => r.code)).toEqual(['request_open', 'request_open']);
    const { request } = sent.find((r) => r.status === 201)!.json;
    expect(request).toEqual({ id: expect.any(String), status: 'submitted', stage: 'requested', label: WANT.label, legal_name: WANT.legal_name, document_type: 'gst', area: '022', reason_code: null, not_regulated: true, created_at: expect.any(String) });
    expect((await page()).request).toEqual(request);
    expect(await q('SELECT not_regulated_at = created_at AS answered FROM voice_line_requests WHERE id = $1', [request.id])).toEqual([{ answered: true }]);
    expect((await page(b.users.admin)).request).toBeNull();
    const seen = async () => { const now = (await page()).request; return now && [now.status, now.stage, now.reason_code]; };
    await staff(request.id, 'checking');
    expect(await seen()).toEqual(['checking', 'checking', null]);
    await staff(request.id, 'needs_customer', 'name_differs');
    expect(await seen()).toEqual(['needs_customer', 'needs_customer', 'name_differs']);
    await staff(request.id, 'checking');
    await worker(a, "UPDATE voice_line_requests SET status = 'approved' WHERE id = $1::uuid", [request.id]);
    expect(await seen()).toEqual(['approved', 'connecting', null]);
    await worker(a, "UPDATE voice_line_requests SET status = 'connected', line_id = $2::uuid WHERE id = $1::uuid", [request.id, a.lineId]);
    expect(await seen()).toBeNull();
    expect(await cancel(request.id)).toMatchObject({ status: 409, code: 'request_closed' });
    // The refusal is shown until the next request.
    const next = (await want()).json.request;
    await staff(next.id, 'rejected', 'not_admitted');
    expect(await seen()).toEqual(['rejected', 'rejected', 'not_admitted']);
    expect(await cancel(next.id)).toMatchObject({ status: 409, code: 'request_closed' });
    expect((await want(a.users.admin, { area: null })).json.request).toMatchObject({ status: 'submitted', area: null });
    expect(await seen()).toEqual(['submitted', 'requested', null]);
  });

  /** `sql` is done but not committed when `route` starts; it is committed once the route waits for it. */
  async function during<T>(sql: string, args: unknown[], route: () => Promise<T>): Promise<T> {
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      const { pid } = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
      await other.query(sql, args);
      const answer = route();
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])).not.toEqual([]), { timeout: 10_000, interval: 20 });
      await other.query('COMMIT');
      return await answer;
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  }

  it('a step we take while the route waits gives a clean refusal, never a server error', async () => {
    const second = await during(`INSERT INTO voice_line_requests(account_id, label, legal_name, document_type, emergency_ack_at) VALUES($1, 'First', 'First', 'gst', now())`, [a.accountId], () => want());
    expect(second).toMatchObject({ status: 409, code: 'request_open' });
    const { id } = (await page()).request!;
    expect(await during('SELECT crm_platform_voice_line_request_set($1, $2, $3, $4, $5)', [id, 'rejected', 'not_admitted', STAFF, REASON], () => cancel(id))).toMatchObject({ status: 409, code: 'request_closed' });
    const last4 = a.number.slice(-4);
    expect(await during('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [a.lineId], () => giveBack({ last4 }))).toMatchObject({ status: 404, code: 'not_found' });
  });

  it.each<[string, () => Promise<{ status: number }>]>([
    ['a change', () => change({ label: 'Shop' })],
    ['giving back', () => giveBack({ last4: a.number.slice(-4) })],
  ])('%s of a line while the workspace is being deleted waits for the workspace and does not hold the line', async (_what, route) => {
    // Signs both in first: a new session would wait for the workspace by itself.
    for (const user of [a.users.admin, a.users.owner]) await page(user);
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      const { pid } = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
      await other.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.accountId]);
      const answer = route();
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])).not.toEqual([]), { timeout: 10_000, interval: 20 });
      await other.query('SELECT 1 FROM voice_lines WHERE id = $1 FOR UPDATE NOWAIT', [a.lineId]);
      await other.query('COMMIT');
      expect((await answer).status).toBe(200);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  it('a request is taken back once, also when two do it at once', async () => {
    const { id } = (await want()).json.request;
    expect((await Promise.all([cancel(id), cancel(id, a.users.owner)])).map((r) => [r.status, r.code]).sort()).toEqual([[200, undefined], [409, 'request_closed']]);
    expect((await page()).request).toBeNull();
    expect(await audits()).toEqual(expect.arrayContaining([
      { action: 'voice.line.requested', user_id: a.users.admin.userId, resource_id: id, metadata: { document_type: 'gst', area: '022' } },
      { action: 'voice.line.request_cancelled', user_id: expect.any(String), resource_id: id, metadata: { status_before: 'submitted' } }]));
    expect((await audits()).filter((row) => row.resource_id === id && row.action === 'voice.line.request_cancelled')).toHaveLength(1);
  });

  it('a business in a regulated financial sector, or one that does not say, is refused and nothing is stored (ca3-d1)', async () => {
    for (const not_regulated of [false, null, 'true', undefined]) expect(await want(a.users.admin, { not_regulated })).toMatchObject({ status: 400, code: 'invalid' });
    expect([(await rows(a))[0].requests, await audits()]).toEqual([null, []]);
  });

  it('a request needs the plan and room for one more line, and a refusal stores nothing', async () => {
    for (const [features, limits] of [[{ voice_agent: false }, {}], [{ voice_agent: true }, { voice_lines: 1 }]]) {
      await terms(features, limits);
      expect(await want()).toMatchObject({ status: 402, code: 'plan_required' });
    }
    expect([(await rows(a))[0].requests, await audits()]).toEqual([null, []]);
    await terms({ voice_agent: true }, { voice_lines: 2 });
    expect((await want()).status).toBe(201);
  });

  it('takes 5 requests in 24 hours, the ones taken back too, and an open one is named first', async () => {
    for (let i = 0; i < 4; i++) expect((await cancel((await want()).json.request.id)).status).toBe(200);
    const { id } = (await want()).json.request;
    expect(await want()).toMatchObject({ status: 409, code: 'request_open' });
    await cancel(id);
    const before = [await rows(a), await audits()];
    expect(await want()).toMatchObject({ status: 429, code: 'too_many' });
    expect([await rows(a), await audits()]).toEqual(before);
    expect((await want(b.users.admin)).status).toBe(201);
    await q("UPDATE voice_line_requests SET created_at = now() - interval '25 hours' WHERE id = $1", [id]);
    expect((await want()).status).toBe(201);
  });

  it("another workspace's request and line are not found, and nothing of it changes", async () => {
    const { id } = (await want(b.users.admin)).json.request;
    const before = await rows(b);
    for (const answer of [await cancel(id), await cancel(id, a.users.owner), await change({ fallback: 'forward', forward_number: '9876543210' }, b.lineId), await giveBack({ last4: b.number.slice(-4) }, b.lineId),
      await giveBack({ cancel: true }, b.lineId), await cancel(randomUUID()), await giveBack({ cancel: true }, randomUUID())]) expect(answer).toMatchObject({ status: 404, code: 'not_found' });
    expect(await rows(b)).toEqual(before);
    expect(await audits()).toEqual([]);
  });

  it('agents, viewers, a restricted admin and a request without its CSRF token change and see nothing', async () => {
    const { id } = (await want()).json.request;
    await change({ fallback: 'forward', forward_number: '9876543210' });
    const before = await rows(a);
    const refused = async (user: FixtureUser, options?: SignedRequestOptions) => [ask(user, 'requests', 'POST', WANT, undefined, options), ask(user, 'request', 'DELETE', undefined, id, options),
      ask(user, 'line', 'PATCH', { forward_number: null }, a.lineId, options), ask(user, 'release', 'POST', { last4: a.number.slice(-4) }, a.lineId, options)];
    const all = [...await refused(a.users.agent), ...await refused(a.users.viewer), ...await refused(a.users.owner, { omitCsrf: true }), ...await refused(a.users.owner, { origin: 'https://other.example' }),
      ask(a.users.agent, 'lines', 'GET'), ask(a.users.viewer, 'lines', 'GET')];
    for (const answer of all) expect((await answer).status).toBe(403);
    await q("INSERT INTO role_permission_restrictions(account_id, role, permission) VALUES($1, 'admin', 'voice.settings')", [a.accountId]);
    for (const answer of [...await refused(a.users.admin), ask(a.users.admin, 'lines', 'GET')]) expect((await answer).status).toBe(403);
    expect(await rows(a)).toEqual(before);
  });

  it('a staff phone is stored as digits, counts as tested only while it is the number we tested, and is never in an audit row', async () => {
    expect(await change({ fallback: 'forward' })).toMatchObject({ status: 400, code: 'forward_number_required' });
    for (const [typed, stored] of [['+91 98765-43210', '919876543210'], ['09198765432', '919198765432'], ['9198765432', '919198765432'], ['0091 (98765) 43210', '919876543210']])
      expect((await change({ forward_number: typed })).json.line, typed).toMatchObject({ forward_number: stored, fallback: 'message', forward_tested: false });
    expect((await change({ fallback: 'forward' })).json.line).toMatchObject({ fallback: 'forward', forward_tested: false });
    await worker(a, 'UPDATE voice_lines SET forward_allowed_number = forward_number WHERE id = $1::uuid', [a.lineId]);
    expect((await page()).lines[0]).toMatchObject({ forward_number: '919876543210', forward_tested: true });
    expect((await change({ label: 'Shop' })).json.line.forward_tested).toBe(true);
    expect((await change({ forward_number: '9876543211' })).json.line).toMatchObject({ fallback: 'forward', forward_tested: false });
    expect(await change({ forward_number: null })).toMatchObject({ status: 400, code: 'forward_number_required' });
    expect((await change({ fallback: 'message', forward_number: null })).json.line).toMatchObject({ forward_number: null, forward_tested: false });
    const written = await audits();
    expect(written.at(-1)).toEqual({ action: 'voice.line.fallback_updated', user_id: a.users.admin.userId, resource_id: a.lineId, metadata: { fields: ['fallback', 'forward_number'], fallback: 'message' } });
    expect(JSON.stringify(written)).not.toMatch(/98765|91987/);
  });

  it('a number of ours is refused like a wrong one, whichever workspace has it, until the phone company has it back', async () => {
    const add = async (t: VoiceTenant, gone: string) => {
      const number = `919${digits(9)}`;
      await q(`INSERT INTO voice_lines(account_id, label, phone_number, deleted_at, provider_released_at) VALUES($1, 'Other', $2, ${gone})`, [t.accountId, number]);
      return number;
    };
    const wrong = await change({ forward_number: '12345' });
    expect([wrong.status, wrong.json]).toEqual([400, { error: 'invalid_forward_number', code: 'invalid_forward_number' }]);
    for (const number of ['', '+1 202 555 0100', '02212345678', '5876543210', '98765432101', 'call me', await add(a, 'NULL, NULL'), await add(b, 'NULL, NULL'), await add(b, 'now(), NULL')])
      expect(await change({ forward_number: number }), number).toEqual(wrong);
    expect((await rows(a))[0].line).toMatchObject({ forward_number: null });
    expect((await change({ forward_number: await add(b, 'now(), now()') })).status).toBe(200);
  });

  it('numbers cannot be tried: without a line of its own a workspace learns nothing, and 10 new numbers an hour are the most', async () => {
    const ours = `919${digits(9)}`;
    await q("INSERT INTO voice_lines(account_id, label, phone_number) VALUES($1, 'Other', $2)", [b.accountId, ours]);
    for (const line of [randomUUID(), b.lineId]) for (const number of [ours, '9876543210'])
      expect(await change({ forward_number: number }, line)).toMatchObject({ status: 404, code: 'not_found' });
    // Those did not count. Our own number counts like any other; the number that is there already does not.
    expect(await change({ forward_number: ours })).toMatchObject({ status: 400, code: 'invalid_forward_number' });
    for (let i = 1; i < 10; i++) expect((await change({ forward_number: `987654321${i}` })).status).toBe(200);
    for (const number of [ours, '9876543210']) expect(await change({ forward_number: number })).toMatchObject({ status: 429, code: 'too_many' });
    expect((await change({ forward_number: '9876543219', fallback: 'forward' })).json.line).toMatchObject({ fallback: 'forward', forward_number: '919876543219' });
    expect((await change({ label: 'Shop' })).status).toBe(200);
    expect((await change({ forward_number: '9876543210' }, b.lineId, b.users.admin)).status).toBe(200);
  });

  it('a label saved while a new staff phone is being stored does not undo it, and saving what is there already leaves no audit row', async () => {
    const saved = await during("UPDATE voice_lines SET forward_number = '919876543210', fallback = 'forward' WHERE id = $1", [a.lineId], () => change({ label: 'Shop' }));
    expect(saved.json.line).toMatchObject({ label: 'Shop', fallback: 'forward', forward_number: '919876543210' });
    expect((await change({ fallback: 'forward', forward_number: '9876543210' })).status).toBe(200);
    expect((await audits()).map((row) => row.action)).toEqual(['voice.line.updated']);
  });

  it('only the owner gives a number back, with its last 4 digits, and can take that back until we act', async () => {
    const last4 = a.number.slice(-4), wrong = String((Number(last4) + 1) % 10_000).padStart(4, '0');
    expect((await giveBack({ last4 }, a.lineId, a.users.admin)).status).toBe(403);
    // The database refuses an admin too, also when the route is left out.
    const admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    await expect(setVoiceLineRelease(admin, a.lineId, last4)).rejects.toThrow(/voice_line_release_owner_only/);
    expect(await giveBack({ last4: wrong })).toMatchObject({ status: 400, code: 'last4_mismatch' });
    expect((await page()).lines[0]).toMatchObject({ stage: 'live', release_requested_at: null });
    const both = await Promise.all([giveBack({ last4 }), giveBack({ last4 })]);
    expect(both.map((r) => [r.status, r.json.line.stage, r.json.line.status])).toEqual([[200, 'giving_back', 'active'], [200, 'giving_back', 'active']]);
    expect((await giveBack({ cancel: true })).json.line).toMatchObject({ stage: 'live', release_requested_at: null });
    expect((await giveBack({ cancel: true })).status).toBe(200);
    expect((await audits()).map((row) => [row.action, row.user_id, row.resource_id, row.metadata])).toEqual(
      ['release_requested', 'release_cancelled'].map((step) => [`voice.line.${step}`, a.users.owner.userId, a.lineId, {}]));

    await giveBack({ last4 });
    // Removed by us for another reason: not listed.
    await q("INSERT INTO voice_lines(account_id, label, phone_number, deleted_at) VALUES($1, 'Mistake', $2, now())", [a.accountId, `9122${digits(8)}`]);
    await worker(a, 'UPDATE voice_lines SET deleted_at = now() WHERE id = $1::uuid', [a.lineId]);
    expect((await giveBack({ cancel: true })).status).toBe(404);
    const former = { id: a.lineId, label: 'Front desk', phone_number: a.number };
    expect(await page()).toMatchObject({ lines: [], former_lines: [{ ...former, stage: 'giving_back' }] });
    expect((await page()).former_lines).toHaveLength(1);
    await worker(a, 'UPDATE voice_lines SET provider_released_at = now() WHERE id = $1::uuid', [a.lineId]);
    expect((await page()).former_lines).toEqual([{ ...former, stage: 'given_back' }]);
    expect((await page(b.users.admin)).former_lines).toEqual([]);
  });

  it('a line says where it is and until when it is paid; unpaid only while rent is taken', async () => {
    const stage = async (sql: string) => { await worker(a, `UPDATE voice_lines SET ${sql} WHERE id = $1::uuid`, [a.lineId]); return (await page()).lines[0].stage; };
    expect([await stage("status = 'pending'"), await stage("status = 'paused'"), await stage("status = 'active'")]).toEqual(['connecting', 'paused', 'live']);
    expect(await stage(`rent_paid_to = '${day(-2)}'`)).toBe('live');
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    expect(await page()).toMatchObject({ rent_paise: null, lines: [{ stage: 'live', rent_paid_to: day(-2) }] });
    await q('SELECT crm_platform_voice_number_price_set($1, NULL, $2, $3)', [RENT, STAFF, REASON]);
    // Without a price for calls nobody can add money, so no rent is asked.
    expect(await page()).toMatchObject({ rent_paise: null, lines: [{ stage: 'live' }] });
    await q('SELECT crm_platform_voice_price_set(600, NULL, $1, $2)', [STAFF, REASON]);
    expect(await page()).toMatchObject({ rent_paise: RENT, lines: [{ stage: 'unpaid' }] });
    expect(await stage(`rent_paid_to = '${day(2)}'`)).toBe('live');
    // The first day not paid is today: rent may still come. The day is India's, where it is 5 h 30 min later than UTC.
    await stage("rent_paid_to = '2030-01-10'");
    const at = async (now: string) => {
      vi.useFakeTimers({ now: new Date(now), toFake: ['Date'] });
      try { return (await listVoiceLines({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' })).lines[0].stage; } finally { vi.useRealTimers(); }
    };
    expect([await at('2030-01-09T12:00:00Z'), await at('2030-01-10T18:29:00Z'), await at('2030-01-10T18:31:00Z')]).toEqual(['live', 'live', 'unpaid']);
    await stage(`rent_paid_to = '${day(-2)}'`);
    vi.stubEnv('VOICE_WALLET_ENABLED', '');
    expect(await page()).toMatchObject({ rent_paise: null, lines: [{ stage: 'live' }] });
  });

  it('the library itself stays inside its workspace and its role', async () => {
    const agent = { accountId: a.accountId, userId: a.users.agent.userId, role: 'agent' as const };
    await expect(updateVoiceLine(agent, a.lineId, { fallback: 'message' })).rejects.toThrow();
    expect((await listVoiceLines({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' })).lines.map((line) => line.id)).toEqual([a.lineId]);
  });

  it('no answer of these tests held an id of the phone company, a trunk, a staff email or a tested number by name, and no log a number or a name', () => {
    expect(answers.length).toBeGreaterThan(80);
    for (const secret of [SUBACCOUNT, COMPLIANCE, REFERENCE, STAFF, a.trunk, b.trunk, b.number, 'subaccount', 'compliance', 'trunk', 'kyc', 'forward_allowed', 'release_requested_by'])
      expect(answers.filter((text) => text.includes(secret) && !(secret === b.number && text.includes(b.lineId))), secret).toEqual([]);
    for (const secret of [a.number, b.number, '98765', WANT.legal_name, SUBACCOUNT, STAFF]) expect(logged.filter((text) => text.includes(secret)), secret).toEqual([]);
  });
});
