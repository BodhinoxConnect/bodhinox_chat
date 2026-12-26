// ca3-d1 on PostgreSQL through the real routes, sessions and roles: an admin writes down, sees and closes complaints about AI calls. An unwanted
// call that is named puts its own number on the do-not-call list, together with the complaint or not at all.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type SignedRequestOptions, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q } from '@/test/tenancy/voice';
import { closeComplaint, recordComplaint } from './complaints';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const CALLER = '919800000001', CONTACT = '919800000002';
const NOT_FOUND = { status: 404, body: { error: 'not_found', code: 'not_found' } };

describe.skipIf(!fixtureDatabaseUrls())('complaints about AI calls on PostgreSQL (ca3-d1)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const logged: string[] = [];

  async function ask(user: FixtureUser, method: 'GET' | 'POST' | 'PATCH', path = '', body?: unknown, options?: SignedRequestOptions) {
    const id = method === 'PATCH' ? path.slice(1) : undefined;
    const request = await signedRequest(user, method, `/api/voice/complaints${path}`, body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const mod = await (id === undefined ? import('@/app/api/voice/complaints/route') : import('@/app/api/voice/complaints/[id]/route'));
    const response = await callRoute((mod as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request, id === undefined ? {} : { id });
    // Any reply shape: the tests assert the fields.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: await response.json() as any };
  }
  const complain = (call_id: string | null, change: object = {}, user = a.users.admin, options?: SignedRequestOptions) =>
    ask(user, 'POST', '', { kind: 'unwanted_call', source: 'caller', call_id, ...change }, options);
  const close = (id: string, result = 'solved', user = a.users.admin, options?: SignedRequestOptions) => ask(user, 'PATCH', `/${id}`, { result }, options);
  /** An ended call in: `phone` for an unknown caller, `contact` for a known one, neither for a hidden number. */
  const newCall = async (o: { phone?: string; contact?: boolean; channel?: string; t?: TenantFixture } = {}) => {
    const t = o.t ?? a;
    return (await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, remote_phone, contact_id, livekit_call_id, max_call_seconds, answered_at, ended_at)
      VALUES($1, $2, 'inbound', 'completed', $3, $4, $5, 300, now(), now()) RETURNING id::text`, [t.accountId, o.channel ?? 'pstn', o.phone ?? null, o.contact ? t.contactId : null, `app_${randomUUID()}`]))[0].id;
  };
  const stored = (t = a) => q('SELECT kind, source, by_staff, call_id::text, created_by::text, closed_at IS NOT NULL AS closed, result FROM voice_complaints WHERE account_id = $1 ORDER BY created_at, id', [t.accountId]);
  const entries = (t = a) => q<{ phone_number: string }>('SELECT phone_number, source, call_id::text, created_by::text, removed_at IS NOT NULL AS removed FROM voice_dnc_entries WHERE account_id = $1 ORDER BY created_at, id', [t.accountId]);
  // Rows of one transaction have the same time.
  const audits = () => q("SELECT user_id::text, action, resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.%' ORDER BY created_at, action", [a.accountId]);
  const byStaff = async () => (await q<{ id: string }>("INSERT INTO voice_complaints(account_id, kind, source, by_staff) VALUES($1, 'privacy', 'authority', true) RETURNING id::text", [a.accountId]))[0].id;

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicecomplaints' }));
    await q('UPDATE contacts SET phone = $2 WHERE id = $1', [a.contactId, `+${CONTACT}`]);
  }, 120_000);
  beforeEach(async () => {
    logged.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED']) vi.stubEnv(name, 'true');
    for (const table of ['voice_dnc_entries', 'voice_complaints', 'voice_calls', 'role_permission_restrictions'])
      await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[a.accountId, b.accountId]]);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action LIKE 'voice.%'", [[a.accountId, b.accountId]]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('an unwanted call puts the number of that call on the list, in its one spelling, and no answer, audit row or log holds it', async () => {
    const by = a.users.admin.userId;
    // With the trunk 0, which the list does not take.
    const unknown = await newCall({ phone: `910${CALLER.slice(2)}` }), known = await newCall({ contact: true });
    const one = await complain(unknown), two = await complain(known, { source: 'operator' });
    expect(one).toEqual({ status: 201, body: { do_not_call: 'listed',
      complaint: { id: expect.any(String), kind: 'unwanted_call', source: 'caller', by_staff: false, call_id: unknown, created_at: expect.any(String), closed_at: null, result: null } } });
    // The number the contact has now, which may not be the one that called.
    expect([two.status, two.body.do_not_call]).toEqual([201, 'listed_contact']);
    const row = { kind: 'unwanted_call', by_staff: false, created_by: by, closed: false, result: null };
    expect(await stored()).toEqual([{ ...row, source: 'caller', call_id: unknown }, { ...row, source: 'operator', call_id: known }]);
    const entry = { source: 'staff', created_by: by, removed: false };
    expect(await entries()).toEqual([{ ...entry, phone_number: CALLER, call_id: unknown }, { ...entry, phone_number: CONTACT, call_id: known }]);
    const trail = await audits();
    expect(trail).toEqual([[one, unknown, 'caller'], [two, known, 'operator']].flatMap(([answer, call_id, source]) => [
      { user_id: by, action: 'voice.complaint.recorded', resource_id: (answer as typeof one).body.complaint.id, metadata: { kind: 'unwanted_call', source, call_id } },
      { user_id: by, action: 'voice.dnc.added', resource_id: expect.any(String), metadata: { source: 'staff', call_id } },
    ]));
    const seen = JSON.stringify([one, two, trail, (await ask(a.users.admin, 'GET')).body]) + logged.join('\n');
    for (const number of [CALLER, CONTACT]) expect(seen).not.toContain(number.slice(2));
    expect([await stored(b), await entries(b)]).toEqual([[], []]);
  });

  it.each<[string, () => Promise<string>]>([
    ['a hidden number', () => newCall()],
    ['a browser test', () => newCall({ channel: 'web_test' })],
    ['a browser test that carries a number', () => newCall({ channel: 'web_test', phone: CALLER })],
    ['a short number', () => newCall({ phone: '12345' })],
    ['a number that starts with 0', () => newCall({ phone: '08012345678' })],
  ])('%s: the complaint is kept, nothing goes on the list, and the answer says so', async (_name, make) => {
    const answer = await complain(await make());
    expect([answer.status, answer.body.do_not_call]).toEqual([201, 'no_number']);
    expect(await stored()).toHaveLength(1);
    expect(await entries()).toEqual([]);
    expect((await audits()).map((row) => row.action)).toEqual(['voice.complaint.recorded']);
  });

  it('only an unwanted call that is named asks for the list', async () => {
    const id = await newCall({ phone: CALLER });
    for (const kind of ['ai_not_said', 'wrong_information', 'privacy', 'other']) expect(await complain(id, { kind }), kind).toMatchObject({ status: 201, body: { do_not_call: null } });
    expect(await complain(null)).toMatchObject({ status: 201, body: { do_not_call: null, complaint: { call_id: null } } });
    expect(await stored()).toHaveLength(5);
    expect(await entries()).toEqual([]);
  });

  it('a number that is on the list already stays as it is, also one the workspace no longer sees; a removed one goes on again', async () => {
    await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'voice')", [a.accountId, CALLER]);
    const id = await newCall({ phone: CALLER });
    expect((await complain(id)).body.do_not_call).toBe('listed');
    await q('UPDATE voice_dnc_entries SET erased_at = now() WHERE account_id = $1', [a.accountId]);
    expect((await complain(id)).body.do_not_call).toBe('listed');
    expect(await entries()).toEqual([{ phone_number: CALLER, source: 'voice', call_id: null, created_by: null, removed: false }]);
    expect((await audits()).map((row) => row.action)).toEqual(['voice.complaint.recorded', 'voice.complaint.recorded']);
    await q('UPDATE voice_dnc_entries SET removed_at = now() WHERE account_id = $1', [a.accountId]);
    expect((await complain(id)).body.do_not_call).toBe('listed');
    expect((await entries()).map((entry) => (entry as unknown as { removed: boolean }).removed)).toEqual([true, false]);
  });

  it('names a call this member may see, else nothing is kept', async () => {
    const theirs = await newCall({ phone: CALLER, t: b }), mine = await newCall({ phone: CALLER });
    for (const id of [theirs, randomUUID()]) expect(await complain(id)).toEqual(NOT_FOUND);
    // The owner took the calls from admins. A complaint without a call is still theirs to write down.
    await q("INSERT INTO role_permission_restrictions(account_id, role, permission, created_by) VALUES($1, 'admin', 'voice.use', $2)", [a.accountId, a.users.owner.userId]);
    expect(await complain(mine)).toEqual(NOT_FOUND);
    expect([await stored(), await entries(), await audits(), await stored(b), await entries(b)]).toEqual([[], [], [], [], []]);
    expect((await complain(null)).status).toBe(201);
  });

  /** Somebody else holds the call with `sql` when the complaint comes, and lets go once it waits. */
  async function whileHeld(id: string, sql: string[]) {
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      for (const statement of sql) await other.query(statement);
      const answer = complain(id);
      await vi.waitFor(async () => expect((await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%voice_complaints%'")).length).toBe(1), { timeout: 20_000, interval: 50 });
      await other.query('COMMIT');
      return await answer;
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  }

  it('a call deleted at the same moment: refused, and nothing is kept', async () => {
    const id = await newCall({ phone: CALLER });
    expect(await whileHeld(id, [`DELETE FROM voice_calls WHERE id = '${id}'`])).toEqual(NOT_FOUND);
    expect([await stored(), await entries(), await audits()]).toEqual([[], [], []]);
  });

  it('the caller asks for no more calls at the same moment (call first, then entry, as dnc.ts): one entry, and no deadlock', async () => {
    const id = await newCall({ phone: CALLER });
    const answer = await whileHeld(id, [`SELECT 1 FROM voice_calls WHERE id = '${id}' FOR UPDATE`,
      `INSERT INTO voice_dnc_entries(account_id, phone_number, source, call_id) VALUES('${a.accountId}', '${CALLER}', 'voice', '${id}')`]);
    expect([answer.status, answer.body.do_not_call]).toEqual([201, 'listed']);
    expect(await entries()).toEqual([{ phone_number: CALLER, source: 'voice', call_id: id, created_by: null, removed: false }]);
  });

  it('the complaint and the entry are kept together or not at all', async () => {
    const id = await newCall({ phone: CALLER });
    await q(`CREATE FUNCTION test_no_entry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no entry'; END $$`);
    try {
      await q(`CREATE TRIGGER test_no_entry BEFORE INSERT ON voice_dnc_entries FOR EACH ROW WHEN (NEW.account_id = '${a.accountId}') EXECUTE FUNCTION test_no_entry()`);
      expect((await complain(id)).status).toBe(500);
    } finally {
      await q('DROP FUNCTION test_no_entry() CASCADE');
    }
    expect([await stored(), await entries(), await audits()]).toEqual([[], [], []]);
    expect(logged.join('\n')).not.toContain(CALLER.slice(2));
  });

  it('is closed once: the first result stays, also with two at the same moment', async () => {
    const { id } = (await complain(null)).body.complaint;
    const answers = await Promise.all([close(id, 'solved'), close(id, 'not_true')]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const won = answers.find((answer) => answer.status === 200)!.body.complaint;
    expect(won).toMatchObject({ id, closed_at: expect.any(String), result: expect.stringMatching(/^(solved|not_true)$/) });
    expect(await close(id, 'not_ours')).toEqual({ status: 409, body: { error: 'complaint_closed', code: 'complaint_closed' } });
    expect((await ask(a.users.owner, 'GET')).body.items).toEqual([won]);
    expect((await audits()).slice(1)).toEqual([{ user_id: a.users.admin.userId, action: 'voice.complaint.closed', resource_id: id, metadata: { result: won.result } }]);
  });

  it('one that our staff wrote down is seen, and not closed by the workspace, open or closed', async () => {
    const id = await byStaff();
    expect((await ask(a.users.admin, 'GET')).body.items).toEqual([expect.objectContaining({ id, by_staff: true, source: 'authority' })]);
    const refused = { status: 409, body: { error: 'complaint_by_staff', code: 'complaint_by_staff' } };
    expect(await close(id, 'solved', a.users.owner)).toEqual(refused);
    expect(await stored()).toEqual([expect.objectContaining({ closed: false, result: null })]);
    await q("UPDATE voice_complaints SET closed_at = now(), result = 'solved' WHERE id = $1", [id]);
    expect(await close(id, 'not_true')).toEqual(refused);
    expect(await audits()).toEqual([]);
  });

  it('gives pages of 25, the open ones first, then the newest, each once', async () => {
    await q(`INSERT INTO voice_complaints(account_id, kind, source, created_by, created_at, closed_at, result)
      SELECT $1, 'other', 'other', $2, now() - make_interval(hours => n / 4), CASE WHEN n % 2 = 0 THEN now() END, CASE WHEN n % 2 = 0 THEN 'solved' END FROM generate_series(1, 56) n`, [a.accountId, a.users.admin.userId]);
    const pages = [];
    for (const page of [0, 1, 2, 3]) pages.push((await ask(a.users.admin, 'GET', `?page=${page}`)).body);
    expect(pages.map((page) => [page.items.length, page.total, page.page, page.page_size])).toEqual([[25, 56, 0, 25], [25, 56, 1, 25], [6, 56, 2, 25], [0, 56, 3, 25]]);
    const all = pages.flatMap((page) => page.items) as { id: string; created_at: string; closed_at: string | null }[];
    expect(new Set(all.map((item) => item.id)).size).toBe(56);
    expect(all.map((item) => item.closed_at === null)).toEqual([...Array(28).fill(true), ...Array(28).fill(false)]);
    // Rows of one moment have an order too, or a page could repeat one.
    for (const part of [all.slice(0, 28), all.slice(28)]) expect(part).toEqual([...part].sort((x, y) => y.created_at.localeCompare(x.created_at) || y.id.localeCompare(x.id)));
    expect((await ask(b.users.admin, 'GET')).body).toEqual({ items: [], total: 0, page: 0, page_size: 25 });
  });

  it('only admins of the workspace, not past the route either; and nothing while a switch is off', async () => {
    const id = await newCall({ phone: CALLER }), { id: open } = (await complain(null)).body.complaint;
    const before = [await stored(), await entries(), await audits()];
    for (const role of ['agent', 'viewer'] as const) {
      const user = a.users[role], member = { accountId: a.accountId, userId: user.userId, role };
      for (const answer of [await complain(id, {}, user), await close(open, 'solved', user), await ask(user, 'GET')]) expect(answer.status, role).toBe(403);
      await expect(recordComplaint(member, { kind: 'other', source: 'other', call_id: null }), role).rejects.toThrow(/row-level security/);
      await expect(closeComplaint(member, open, 'solved'), role).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(await close(open, 'solved', b.users.owner)).toEqual(NOT_FOUND);
    for (const options of [{ omitCsrf: true }, { origin: 'https://other.example' }])
      for (const answer of [await complain(id, {}, a.users.admin, options), await close(open, 'solved', a.users.admin, options)]) expect(answer.status).toBe(403);
    for (const off of ['VOICE_LINES_ENABLED', 'VOICE_AGENT_ENABLED']) {
      vi.stubEnv(off, '');
      for (const answer of [await complain(id), await close(open), await ask(a.users.admin, 'GET')]) expect(answer, off).toEqual(NOT_FOUND);
      vi.stubEnv(off, 'true');
    }
    expect([await stored(), await entries(), await audits()]).toEqual(before);
  });
});
