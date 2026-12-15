/// <reference types="vite/client" />
// Khaga Support test case ids (testing-team tickets spec §4.3) on PostgreSQL, through the real member routes,
// with the support app's lookup stubbed. In a workspace on SUPPORT_TEST_CASE_ACCOUNTS: the drafts answer
// says testCases, the check route answers each status, a send with a valid id stamps test_case on the bug
// annotation only and ticket.created in the outbox carries it, a retried clientRef gives one ticket, and an
// unknown id, a wrong module, notes on different modules or the lookup being down refuse the send with
// nothing stored. In any other workspace (a customer) the drafts answer has no testCases key, the check
// route is 404 and a send with testCaseId is 400 with nothing stored. Tenancy: another member's or another
// workspace's draft in the check or the send is 400 invalid; a test_case in a browser annotation or draft
// is refused. Security: the check route needs the session, Origin and CSRF header, and is rate limited.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import type { TestCaseLookup } from '@/lib/support/link/test-cases';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/support/khaga', () => ({ answerWithKhaga: async () => ({ body: 'Khaga', notice: null, articleIds: [] }) }));
const stub = vi.hoisted(() => ({ calls: [] as string[], answer: ((): TestCaseLookup => ({ state: 'unavailable' })) as (id: string) => TestCaseLookup }));
vi.mock('@/lib/support/link/test-cases', () => ({
  lookupTestCase: async (id: string) => { stub.calls.push(id); return stub.answer(id); },
}));

import * as list from '@/app/api/support/conversations/route';
import * as messages from '@/app/api/support/conversations/[id]/messages/route';
import * as drafts from '@/app/api/support/drafts/route';
import * as check from '@/app/api/support/test-cases/check/route';

const databases = fixtureDatabaseUrls();
const tag = randomUUID().slice(0, 8);
const CONTACTS = { state: 'found', testCase: { id: 'CON-PPL-01', title: 'Table loads', module: { id: 'contacts', title: 'Contacts' }, area: null } } as const;
const INBOX = { state: 'found', testCase: { id: 'INB-LIST-02', title: 'List loads', module: { id: 'inbox', title: 'Inbox' }, area: null } } as const;
const catalogue = (id: string): TestCaseLookup => (id === 'CON-PPL-01' ? CONTACTS : id === 'INB-LIST-02' ? INBOX : { state: 'unknown' });

type Json = Record<string, unknown> & { thread?: { messages: { annotations: Record<string, unknown>[] | null }[] } };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(t: TenantFixture, role: FixtureRole, method: string, url: string, body?: unknown,
  opts: { omitCsrf?: boolean; origin?: string } = {}): Promise<{ status: number; json: Json }> {
  const id = /conversations\/([^/]+)\/messages/.exec(url)?.[1];
  const handler = (url === '/api/support/test-cases/check' ? check.POST : url === '/api/support/drafts' ? drafts[method as 'GET']
    : id ? messages.POST : list.POST) as unknown as Handler;
  const response = await callRoute<Record<string, string>>(handler, await signedRequest(t.users[role], method, url, body, opts), id ? { id } : {});
  return { status: response.status, json: (await response.json()) as Json };
}

const draftOf = (t: TenantFixture, role: FixtureRole, kind: string | null, path = '/contacts') => fixtureOwnerPool().query<{ id: string }>(
  `INSERT INTO support_drafts(account_id,user_id,path,selector,element,note,details) VALUES($1,$2,$3,'main','{"tag":"main"}',$4,$5)
   RETURNING id::text`, [t.accountId, t.users[role].userId, path, `Note ${tag}`,
    kind ? JSON.stringify({ report: { kind, did: null, expected: null, happened: null } }) : null])
  .then((r) => r.rows[0].id);
const count = (sql: string, params: unknown[]) => fixtureOwnerPool().query<{ n: number }>(sql, params).then((r) => r.rows[0].n);
const threads = (t: TenantFixture) => count('SELECT count(*)::int AS n FROM support_conversations WHERE account_id=$1', [t.accountId]);
const outboxRows = (t: TenantFixture) => count('SELECT count(*)::int AS n FROM support_link_outbox WHERE account_id=$1', [t.accountId]);
const send = (t: TenantFixture, role: FixtureRole, draftIds: string[], testCaseId?: string, clientRef = randomUUID()) =>
  call(t, role, 'POST', '/api/support/conversations', {
    message: `Bug ${tag}`, draftIds, clientRef, handoff: { topic: 'broken' }, ...(testCaseId === undefined ? {} : { testCaseId }),
  });

describe.skipIf(!databases)('Khaga Support test case ids on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'support-test-case' });
    ({ a, b } = pair);
  }, 60000);
  beforeEach(() => {
    vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'true');
    vi.stubEnv('KHAGA_SUPPORT_ACCOUNTS', '');
    // Workspace a is the internal testing workspace; b is a customer.
    vi.stubEnv('SUPPORT_TEST_CASE_ACCOUNTS', a.accountId);
    stub.answer = catalogue;
    stub.calls = [];
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('says testCases only to the allow-listed workspace, and is off for everyone with an empty list', async () => {
    expect((await call(a, 'agent', 'GET', '/api/support/drafts')).json).toMatchObject({ testCases: true });
    expect((await call(b, 'agent', 'GET', '/api/support/drafts')).json).not.toHaveProperty('testCases');
    vi.stubEnv('SUPPORT_TEST_CASE_ACCOUNTS', '');
    expect((await call(a, 'agent', 'GET', '/api/support/drafts')).json).not.toHaveProperty('testCases');
    const draft = await draftOf(a, 'agent', 'bug');
    expect(await call(a, 'agent', 'POST', '/api/support/test-cases/check', { id: 'CON-PPL-01', draftIds: [draft] }))
      .toMatchObject({ status: 404, json: { code: 'not_found' } });
    expect(await send(a, 'agent', [draft], 'CON-PPL-01')).toMatchObject({ status: 400, json: { code: 'invalid' } });
    expect(stub.calls).toEqual([]);
  });

  it('refuses a customer: check route 404, a send with testCaseId 400, nothing stored', async () => {
    const draft = await draftOf(b, 'agent', 'bug');
    const before = [await threads(b), await outboxRows(b)];
    expect(await call(b, 'agent', 'POST', '/api/support/test-cases/check', { id: 'CON-PPL-01', draftIds: [draft] }))
      .toMatchObject({ status: 404, json: { code: 'not_found' } });
    expect(await send(b, 'agent', [draft], 'CON-PPL-01')).toMatchObject({ status: 400, json: { code: 'invalid' } });
    expect(await send(b, 'agent', [draft], null as unknown as string)).toMatchObject({ status: 400, json: { code: 'invalid' } });
    expect([await threads(b), await outboxRows(b)]).toEqual(before);
    expect(await count('SELECT count(*)::int AS n FROM support_drafts WHERE id=$1', [draft])).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM support_messages WHERE account_id=$1 AND body=$2', [b.accountId, `Bug ${tag}`])).toBe(0);
    expect(stub.calls).toEqual([]);
  });

  it('answers each status from the check route', async () => {
    const contacts = await draftOf(a, 'agent', 'bug');
    const inbox = await draftOf(a, 'agent', null, '/inbox');
    const idea = await draftOf(a, 'agent', 'idea');
    const check = (id: string, draftIds: string[]) => call(a, 'agent', 'POST', '/api/support/test-cases/check', { id, draftIds });
    expect((await check('CON-PPL-01', [contacts, idea])).json).toEqual({
      status: 'ok', testCase: { id: 'CON-PPL-01', title: 'Table loads', module: { id: 'contacts', title: 'Contacts' } }, pageModules: ['contacts'] });
    expect((await check('CON-XXX-99', [contacts])).json).toEqual({ status: 'unknown' });
    expect((await check('INB-LIST-02', [contacts])).json).toMatchObject({ status: 'wrong_module', pageModules: ['contacts'] });
    expect((await check('CON-PPL-01', [contacts, inbox])).json).toEqual({ status: 'mixed' });
    expect((await check('CON-PPL-01', [idea])).json).toEqual({ status: 'not_allowed' });
    stub.answer = () => ({ state: 'unavailable' });
    expect((await check('CON-PPL-01', [contacts])).json).toEqual({ status: 'unavailable' });
    // Only the test id went to the lookup.
    expect(stub.calls.every((id) => /^[A-Z]+-[A-Z0-9]+-\d+$/.test(id))).toBe(true);
    for (const bad of [{ id: 'con-ppl-01', draftIds: [contacts] }, { id: 'CON-PPL-01', draftIds: [] }, { id: 'CON-PPL-01' },
      { id: 'CON-PPL-01', draftIds: [contacts], path: '/inbox' }]) {
      expect(await call(a, 'agent', 'POST', '/api/support/test-cases/check', bad), JSON.stringify(bad)).toMatchObject({ status: 400 });
    }
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id = ANY($1::uuid[])', [[contacts, inbox, idea]]);
  });

  it('stamps a valid test case on the bug annotation only, carries it in ticket.created, and lands once on a retry', async () => {
    const bug = await draftOf(a, 'admin', 'bug');
    const idea = await draftOf(a, 'admin', 'idea');
    const clientRef = randomUUID();
    const sent = await send(a, 'admin', [bug, idea], 'CON-PPL-01', clientRef);
    expect(sent.status).toBe(201);
    const annotations = sent.json.thread!.messages[0].annotations!;
    const stamp = { id: 'CON-PPL-01', title: 'Table loads', module: { id: 'contacts', title: 'Contacts' } };
    expect(annotations.find((x) => x.id === bug)).toMatchObject({ test_case: stamp });
    expect(annotations.find((x) => x.id === idea)).not.toHaveProperty('test_case');
    const id = String(sent.json.id);
    const [event] = (await fixtureOwnerPool().query<{ kind: string; data: { messages: { annotations: Record<string, unknown>[] }[] } }>(
      "SELECT kind, payload->'data' AS data FROM support_link_outbox WHERE conversation_id=$1 AND kind='ticket.created'", [id])).rows;
    const linked = event.data.messages.flatMap((m) => m.annotations);
    expect(linked.find((x) => x.id === bug)).toMatchObject({ test_case: stamp });

    const retry = await send(a, 'admin', [bug, idea], 'CON-PPL-01', clientRef);
    expect(retry).toMatchObject({ status: 200, json: { id } });
    expect(await count("SELECT count(*)::int AS n FROM support_link_outbox WHERE conversation_id=$1 AND kind='ticket.created'", [id])).toBe(1);

    // A later message in the thread is checked and stamped the same way.
    const next = await draftOf(a, 'admin', 'bug');
    const added = await call(a, 'admin', 'POST', `/api/support/conversations/${id}/messages`,
      { message: `More ${tag}`, draftIds: [next], clientRef: randomUUID(), testCaseId: 'CON-PPL-01' });
    expect(added.status).toBe(201);
    expect(added.json.thread!.messages.at(-1)!.annotations![0]).toMatchObject({ id: next, test_case: stamp });
    const another = await draftOf(a, 'admin', 'bug');
    expect(await call(a, 'admin', 'POST', `/api/support/conversations/${id}/messages`,
      { message: `Wrong ${tag}`, draftIds: [another], testCaseId: 'INB-LIST-02' })).toMatchObject({ status: 400, json: { code: 'test_case_module' } });
    expect(await count('SELECT count(*)::int AS n FROM support_drafts WHERE id=$1', [another])).toBe(1);
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id=$1', [another]);
  });

  it('sends without a test case as before ("Send without it")', async () => {
    const bug = await draftOf(a, 'admin', 'bug');
    const sent = await send(a, 'admin', [bug]);
    expect(sent.status).toBe(201);
    expect(sent.json.thread!.messages[0].annotations![0]).not.toHaveProperty('test_case');
  });

  it.each([
    ['an unknown id', 'CON-XXX-99', [] as string[], 400, 'test_case_unknown'],
    ['a test case of another module', 'INB-LIST-02', [], 400, 'test_case_module'],
    ['notes on different modules', 'CON-PPL-01', ['/inbox'], 400, 'test_case_mixed'],
    ['the lookup down', 'CON-PPL-01', [], 503, 'test_case_unavailable'],
  ])('refuses %s and stores nothing', async (name, id, morePaths, status, code) => {
    if (name === 'the lookup down') stub.answer = () => ({ state: 'unavailable' });
    const ids = [await draftOf(a, 'owner', 'bug'), ...await Promise.all(morePaths.map((p) => draftOf(a, 'owner', 'bug', p)))];
    const before = [await threads(a), await outboxRows(a)];
    expect(await send(a, 'owner', ids, id)).toMatchObject({ status, json: { code } });
    expect([await threads(a), await outboxRows(a)]).toEqual(before);
    expect(await count('SELECT count(*)::int AS n FROM support_drafts WHERE id = ANY($1::uuid[])', [ids])).toBe(ids.length);
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id = ANY($1::uuid[])', [ids]);
  });

  it("refuses another member's or another workspace's draft in the check and the send", async () => {
    const teammate = await draftOf(a, 'agent', 'bug');
    const elsewhere = await draftOf(b, 'admin', 'bug');
    const before = [await threads(a), await outboxRows(a)];
    for (const draft of [teammate, elsewhere]) {
      expect(await call(a, 'admin', 'POST', '/api/support/test-cases/check', { id: 'CON-PPL-01', draftIds: [draft] }))
        .toMatchObject({ status: 400, json: { code: 'invalid' } });
      expect(await send(a, 'admin', [draft], 'CON-PPL-01')).toMatchObject({ status: 400, json: { code: 'invalid' } });
    }
    expect([await threads(a), await outboxRows(a)]).toEqual(before);
    expect(stub.calls).toEqual([]);
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id = ANY($1::uuid[])', [[teammate, elsewhere]]);
  });

  it('never takes test_case from the browser: in an annotation or a draft it is refused', async () => {
    const annotation = { id: randomUUID(), path: '/contacts', element: { tag: 'main', role: null, label: null }, note: 'Spoof',
      selector: 'main', rect: null, viewport: null, screenshot_id: null, captured_at: new Date().toISOString(),
      test_case: { id: 'CON-PPL-01', title: 'Spoofed', module: { id: 'contacts', title: 'Contacts' } } };
    expect(await call(a, 'admin', 'POST', '/api/support/conversations', { message: `Spoof ${tag}`, annotations: [annotation] }))
      .toMatchObject({ status: 400, json: { code: 'invalid' } });
    expect(await call(a, 'admin', 'POST', '/api/support/drafts', { path: '/contacts', selector: 'main', element: { tag: 'main' }, note: 'Spoof',
      test_case: { id: 'CON-PPL-01' } })).toMatchObject({ status: 400, json: { code: 'invalid' } });
    // A test_case written into a stored draft's details (not possible through the API) is still never sent on.
    const planted = (await fixtureOwnerPool().query<{ id: string }>(
      `INSERT INTO support_drafts(account_id,user_id,path,selector,element,note,details) VALUES($1,$2,'/contacts','main','{"tag":"main"}','Planted',$3)
       RETURNING id::text`, [a.accountId, a.users.admin.userId, JSON.stringify({ test_case: { id: 'CON-PPL-01' } })])).rows[0].id;
    const sent = await send(a, 'admin', [planted]);
    expect(sent.status).toBe(201);
    expect(sent.json.thread!.messages[0].annotations![0]).not.toHaveProperty('test_case');
    expect(await count('SELECT count(*)::int AS n FROM support_messages WHERE body=$1', [`Spoof ${tag}`])).toBe(0);
  });

  it('needs the session, the Origin and the CSRF header on the check route, and rate limits it', async () => {
    const draft = await draftOf(a, 'agent', 'bug');
    const body = { id: 'CON-PPL-01', draftIds: [draft] };
    expect((await call(a, 'agent', 'POST', '/api/support/test-cases/check', body, { omitCsrf: true })).status).toBe(403);
    expect((await call(a, 'agent', 'POST', '/api/support/test-cases/check', body, { origin: 'https://evil.example' })).status).toBe(403);
    const anonymous = await callRoute(check.POST as unknown as Handler, new Request('http://localhost/api/support/test-cases/check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), {});
    expect(anonymous.status).toBe(401);
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await call(a, 'agent', 'POST', '/api/support/test-cases/check', body)).status);
    expect(statuses).toContain(429);
    await fixtureOwnerPool().query('DELETE FROM support_drafts WHERE id=$1', [draft]);
  });

  it('never stores the member text outside the support tables', async () => {
    expect(await count('SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND metadata::text LIKE $2', [a.accountId, `%${tag}%`])).toBe(0);
  });
});
