// ca3-d1 on PostgreSQL through the real routes, sessions and roles: an admin sees the do-not-call list, types a number in and takes one off; an
// agent adds the number of a call. And what becomes of an entry when its contact is erased or merged, its call deleted, and the time is over.
// What a caller asks for in a call: dnc.integration. What the tables refuse by themselves: voice-rules-tables. The numbers are invented.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type SignedRequestOptions, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q } from '@/test/tenancy/voice';
import { deleteVoiceCall } from './delete-call';
import { listCaller } from './dnc';
import { addCallToDnc, addPhoneToDnc, listDncEntries, removeFromDnc } from './dnc-list';
import { sweepVoiceData } from './retention';
import { voiceCallDetail } from './review';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const CALLER = '919800000001', CONTACT = '919800000002', OTHER = '919800000003';
const LISTED = { status: 200, body: { do_not_call: 'listed' } }, OF_CONTACT = { status: 200, body: { do_not_call: 'listed_contact' } };
const refused = (status: number, code: string) => ({ status, body: { error: code, code } });
const NOT_FOUND = refused(404, 'not_found');
type Entry = { phone_number: string; source: string; call_id: string | null; created_by: string | null; removed: boolean; hidden: boolean };

describe.skipIf(!fixtureDatabaseUrls())('the do-not-call list on PostgreSQL (ca3-d1)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const logged: string[] = [];

  async function answerOf(method: string, request: Request, id?: string) {
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const mod = await (id === undefined ? import('@/app/api/voice/dnc/route') : import('@/app/api/voice/dnc/[id]/route'));
    const response = await callRoute((mod as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request, id === undefined ? {} : { id });
    // Any reply shape: the tests assert the fields.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: await response.json() as any };
  }
  const ask = async (user: FixtureUser, method: 'GET' | 'POST' | 'DELETE', path = '', body?: unknown, options?: SignedRequestOptions) =>
    answerOf(method, await signedRequest(user, method, `/api/voice/dnc${path}`, body, options), method === 'DELETE' ? path.slice(1) : undefined);
  const add = (body: object, user = a.users.admin, options?: SignedRequestOptions) => ask(user, 'POST', '', body, options);
  const remove = (id: string, user = a.users.admin, body: unknown = { asked_again: true }, options?: SignedRequestOptions) => ask(user, 'DELETE', `/${id}`, body, options);
  const list = async (user = a.users.admin) => (await ask(user, 'GET')).body;

  /** An ended call in: `phone` for an unknown caller, `contact` for a known one with their chat, neither for a hidden number. */
  const newCall = async (o: { phone?: string; contact?: string | true; channel?: string; t?: TenantFixture } = {}) => {
    const t = o.t ?? a, known = o.contact === true;
    return (await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, remote_phone, contact_id, conversation_id, livekit_call_id, max_call_seconds, answered_at, ended_at)
      VALUES($1, $2, 'inbound', 'completed', $3, $4, $5, $6, 300, now(), now()) RETURNING id::text`,
    [t.accountId, o.channel ?? 'pstn', o.phone ?? null, known ? t.contactId : o.contact ?? null, known ? t.conversationId : null, `app_${randomUUID()}`]))[0].id;
  };
  const newContact = async (phone: string, email: string | null = null) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id, user_id, phone, email, name) VALUES($1, $2, $3, $4, 'Caller') RETURNING id::text", [a.accountId, a.users.owner.userId, phone, email]))[0].id;
  /** An entry as the owner of the table writes it: any source, and taken off `removedDays` ago. */
  const newEntry = async (phone: string, o: { source?: string; call?: string; t?: TenantFixture; removedDays?: number; hidden?: boolean } = {}) => (await q<{ id: string }>(
    `INSERT INTO voice_dnc_entries(account_id, phone_number, source, call_id, removed_at, erased_at)
     VALUES($1, $2, $3, $4, now() - make_interval(hours => $5), CASE WHEN $6 THEN now() END) RETURNING id::text`,
    [(o.t ?? a).accountId, phone, o.source ?? 'voice', o.call ?? null, o.removedDays === undefined ? null : Math.round(o.removedDays * 24), !!o.hidden]))[0].id;
  const entries = (t = a) => q<Entry>(`SELECT phone_number, source, call_id::text, created_by::text, removed_at IS NOT NULL AS removed, erased_at IS NOT NULL AS hidden
    FROM voice_dnc_entries WHERE account_id = $1 ORDER BY created_at, id`, [t.accountId]);
  const audits = (t = a) => q<{ user_id: string; action: string; resource_id: string | null; metadata: object }>(
    "SELECT user_id::text, action, resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.dnc.%' ORDER BY created_at, action", [t.accountId]);
  /** What a call out will ask before it dials, as the worker. */
  const blocked = (phone: string, t = a) => withTenant({ accountId: t.accountId, role: 'owner' }, async (tx) =>
    (await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_dnc_entries WHERE account_id = ${t.accountId}::uuid AND phone_number = ${phone} AND removed_at IS NULL`).length === 1, getWorkerPrisma());
  const erase = (contactId: string) => runContactErasure(a.accountId, { contactId, requestedBy: a.users.owner.userId }, randomUUID());
  const member = (user: FixtureUser, role: 'owner' | 'admin' | 'agent' | 'viewer', t = a) => ({ accountId: t.accountId, userId: user.userId, role });
  const staff = (phone_number: string, over: Partial<Entry> = {}): Entry =>
    ({ phone_number, source: 'staff', call_id: null, created_by: a.users.admin.userId, removed: false, hidden: false, ...over });

  /** Runs `act` while another connection holds what `sql` took; it lets go once `act` waits, after `then`. */
  async function whileHeld<T>(sql: string[], act: () => Promise<T>, then: string[] = []): Promise<T> {
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      for (const statement of sql) await other.query(statement);
      const acting = act();
      acting.catch(() => undefined);
      await vi.waitFor(async () => expect((await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBeGreaterThan(0), { timeout: 20_000, interval: 10 });
      for (const statement of then) await other.query(statement);
      await other.query('COMMIT');
      return await acting;
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  }

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicednclist' }));
    await q('UPDATE contacts SET phone = $2 WHERE id = $1', [a.contactId, `+${CONTACT}`]);
  }, 120_000);
  beforeEach(async () => {
    logged.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED']) vi.stubEnv(name, 'true');
    const both = [[a.accountId, b.accountId]];
    for (const table of ['voice_dnc_entries', 'voice_complaints', 'voice_calls', 'role_permission_restrictions']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, both);
    await q('DELETE FROM contacts WHERE account_id = $1 AND id <> $2', [a.accountId, a.contactId]);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND (action LIKE 'voice.%' OR action = 'contact.erased')", both);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => {
    vi.unstubAllEnvs(); vi.restoreAllMocks();
    for (const number of [CALLER, CONTACT, OTHER]) expect(logged.join('\n')).not.toContain(number.slice(2));
  });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('an agent adds the number of a call they may see, and learns nothing else: no list, no number, no entry id', async () => {
    const id = await newCall({ contact: true }), agent = a.users.agent;
    expect(await add({ call_id: id.toUpperCase() }, agent)).toEqual(OF_CONTACT);
    expect(await entries()).toEqual([staff(CONTACT, { call_id: id, created_by: agent.userId })]);
    // The agent may not read the entry, so the row names the call.
    expect(await audits()).toEqual([{ user_id: agent.userId, action: 'voice.dnc.added', resource_id: null, metadata: { source: 'staff', call_id: id } }]);
    // An unknown caller's call has no chat: only admins see it.
    const unknown = await newCall({ phone: OTHER });
    expect(await add({ call_id: unknown }, agent)).toEqual(NOT_FOUND);
    expect(await add({ phone: `+${OTHER}` }, agent)).toMatchObject({ status: 403 });
    expect(await ask(agent, 'GET')).toMatchObject({ status: 403 });
    expect(await remove((await list()).items[0].id, agent)).toMatchObject({ status: 403 });
    expect(await entries()).toHaveLength(1);
    expect(await add({ call_id: unknown })).toEqual(LISTED);
    expect((await audits())[1]).toMatchObject({ resource_id: expect.any(String), metadata: { source: 'staff', call_id: unknown } });
  });

  it.each<[string, () => Promise<string>]>([
    ['a hidden number', () => newCall()],
    ['a browser test that carries a number', () => newCall({ channel: 'web_test', phone: CALLER })],
    ['a short number', () => newCall({ phone: '12345' })],
    ['a number that starts with 0', () => newCall({ phone: '08012345678' })],
  ])('%s cannot be added from its call, and the call page offers nothing', async (_name, make) => {
    const id = await make();
    expect(await add({ call_id: id })).toEqual(refused(409, 'no_number'));
    expect([await entries(), await audits()]).toEqual([[], []]);
    expect((await voiceCallDetail(member(a.users.admin, 'admin'), id)).do_not_call).toBeNull();
  });

  it('the call page offers a complaint to those the route takes one from, also without a number, but not for a browser test or with the switch off', async () => {
    const hidden = await newCall(), known = await newCall({ contact: true }), test = await newCall({ channel: 'web_test' });
    const offers = async (role: 'admin' | 'agent' | 'owner', id: string) => (await voiceCallDetail(member(a.users[role], role), id)).can_complain;
    expect([await offers('admin', hidden), await offers('owner', hidden), await offers('admin', known), await offers('agent', known), await offers('admin', test)]).toEqual([true, true, true, false, false]);
    await q("INSERT INTO role_permission_restrictions(account_id, role, permission, created_by) VALUES($1, 'admin', 'voice.settings', $2)", [a.accountId, a.users.owner.userId]);
    expect([await offers('admin', hidden), await offers('owner', hidden)]).toEqual([false, true]);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(await offers('owner', hidden)).toBe(false);
  });

  it('a known caller: the number the contact has now goes on the list, and the answer says it is that one', async () => {
    const person = await newContact(`+${CALLER}`), id = await newCall({ contact: person });
    await q('UPDATE contacts SET phone = $2 WHERE id = $1', [person, `+${OTHER}`]);
    expect(await add({ call_id: id })).toEqual(OF_CONTACT);
    expect((await entries()).map((row) => row.phone_number)).toEqual([OTHER]);
  });

  it('no country is guessed: a contact saved without the country code is listed as saved, and a number abroad with ten digits is whole', async () => {
    expect(await add({ call_id: await newCall({ contact: await newContact('9800000004') }) })).toEqual(OF_CONTACT);
    expect(await add({ call_id: await newCall({ phone: '6591234567' }) })).toEqual(LISTED);
    expect(await add({ phone: '+65 9123 4568' })).toEqual(LISTED);
    expect((await entries()).map((row) => row.phone_number)).toEqual(['9800000004', '6591234567', '6591234568']);
  });

  it('an admin types a number in, with its country code, and every spelling is one number', async () => {
    for (const phone of [`+${CALLER}`, ' +91 98000-00001 ', '0091 9800000001', '+91 (0) 98000 00001']) expect(await add({ phone }), phone).toEqual(LISTED);
    expect(await add({ phone: '+1 (202) 555-0123' })).toEqual(LISTED);
    expect(await entries()).toEqual([staff(CALLER), staff('12025550123')]);
    const trail = await audits();
    expect(trail).toEqual([1, 2].map(() => ({ user_id: a.users.admin.userId, action: 'voice.dnc.added', resource_id: expect.any(String), metadata: { source: 'staff', call_id: null } })));
    expect(JSON.stringify(trail)).not.toMatch(/98000|202555/);
  });

  it.each(['98000 00001', '09800000001', CALLER, 'call me', '+91 98000', '+91 98000 0000', '+91 98000 000011', '+', '+0 98000 00001', '+91 98000 0000x', '+1234567890123456', '+1 123 555 0123', '000', "'+919800000001"])(
    'refuses "%s" as typed: no country code, or not a phone number', async (phone) => {
      expect(await add({ phone })).toEqual(refused(400, 'invalid_phone'));
      expect([await entries(), await audits()]).toEqual([[], []]);
    });

  it('takes a call or a number and nothing else, never a number beside a call', async () => {
    const id = await newCall({ phone: CALLER });
    for (const body of [{}, { call_id: id, phone: `+${OTHER}` }, { call_id: id, source: 'voice' }, { phone: `+${OTHER}`, account_id: b.accountId }, { call_id: 'x' }, { call_id: null }, { phone: '' }, { phone: 9800000001 }, { phone: '+'.repeat(41) }, []])
      expect(await add(body), JSON.stringify(body)).toEqual(refused(400, 'invalid'));
    for (const page of ['-1', 'x', '10000', '1.5']) expect(await ask(a.users.admin, 'GET', `?page=${page}`), page).toEqual(refused(400, 'invalid'));
    expect(await entries()).toEqual([]);
  });

  it('a number that counts already gives the same answer and changes nothing, also a hidden one and a complaint; a removed one counts again', async () => {
    const hidden = await newEntry(CALLER, { hidden: true }), complaint = await newEntry(OTHER, { source: 'complaint' }), first = await newEntry(CONTACT);
    const before = await entries(), calls = [await newCall({ phone: CALLER }), await newCall({ phone: OTHER }), await newCall({ contact: true })];
    for (const phone of [CALLER, OTHER, CONTACT]) expect(await add({ phone: `+${phone}` })).toEqual(LISTED);
    expect([await add({ call_id: calls[0] }), await add({ call_id: calls[1] }), await add({ call_id: calls[2] })]).toEqual([LISTED, LISTED, OF_CONTACT]);
    expect([await entries(), await audits()]).toEqual([before, []]);
    expect((await list()).items.map((item: { id: string }) => item.id).sort()).toEqual([complaint, first].sort());
    expect(await remove(hidden)).toEqual(NOT_FOUND);
    expect(await remove(first)).toEqual({ status: 200, body: { ok: true } });
    expect(await add({ call_id: calls[2] })).toEqual(OF_CONTACT);
    expect((await entries()).filter((row) => row.phone_number === CONTACT).map((row) => row.removed)).toEqual([true, false]);
  });

  it('taking one off needs the word that the person asked, is done once, and is kept with who did it', async () => {
    const call = await newCall({ phone: CALLER }), id = await newEntry(CALLER, { call });
    for (const body of [undefined, {}, { asked_again: false }, { asked_again: 'true' }, { asked_again: true, id }]) expect(await remove(id, a.users.admin, body ?? null), JSON.stringify(body)).toEqual(refused(400, 'invalid'));
    expect(await blocked(CALLER)).toBe(true);
    const answers = await Promise.all([remove(id), remove(id, a.users.owner)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 404]);
    const by = (answers[0].status === 200 ? a.users.admin : a.users.owner).userId;
    expect(await q("SELECT removed_by::text, removed_at > now() - interval '5 minutes' AS now, call_id::text FROM voice_dnc_entries WHERE id = $1", [id])).toEqual([{ removed_by: by, now: true, call_id: call }]);
    expect(await audits()).toEqual([{ user_id: by, action: 'voice.dnc.removed', resource_id: id, metadata: { source: 'voice', call_id: call, asked_again: true } }]);
    expect([await list(), await blocked(CALLER)]).toEqual([{ items: [], total: 0, page: 0, page_size: 25 }, false]);
    for (const missing of [randomUUID(), 'x']) expect(await remove(missing)).toEqual(NOT_FOUND);
  });

  it('nobody in the workspace takes off an entry of a complaint, the owner neither', async () => {
    const id = await newEntry(CALLER, { source: 'complaint' });
    for (const user of [a.users.admin, a.users.owner]) expect(await remove(id, user)).toEqual(refused(409, 'from_complaint'));
    expect([await blocked(CALLER), await audits()]).toEqual([true, []]);
  });

  it('gives pages of 25, the newest first, each once', async () => {
    await q(`INSERT INTO voice_dnc_entries(account_id, phone_number, source, created_at)
      SELECT $1, '91980000' || (1000 + n), 'staff', now() - make_interval(mins => n / 4) FROM generate_series(1, 55) n`, [a.accountId]);
    const pages = await Promise.all([0, 1, 2, 3].map(async (page) => (await ask(a.users.admin, 'GET', `?page=${page}`)).body));
    expect(pages.map((page) => [page.items.length, page.total, page.page])).toEqual([[25, 55, 0], [25, 55, 1], [5, 55, 2], [0, 55, 3]]);
    const all = pages.flatMap((page) => page.items) as { id: string; created_at: string }[];
    expect(new Set(all.map((item) => item.id)).size).toBe(55);
    // Rows of one moment have an order too, or a page could repeat one.
    expect(all).toEqual([...all].sort((x, y) => y.created_at.localeCompare(x.created_at) || y.id.localeCompare(x.id)));
    expect(all[0]).toEqual({ id: expect.any(String), phone_number: expect.stringMatching(/^91980000100[1-3]$/), source: 'staff', call_id: null, created_at: expect.any(String) });
  });

  it('two workspaces: the same number in both, and nothing of the other can be seen, added from or taken off', async () => {
    const theirs = await newEntry(CALLER, { t: b }), call = await newCall({ phone: OTHER, t: b });
    expect(await add({ phone: `+${CALLER}` })).toEqual(LISTED);
    expect((await list()).items).toHaveLength(1);
    expect((await list(b.users.admin)).items.map((item: { id: string }) => item.id)).toEqual([theirs]);
    expect(await add({ call_id: call })).toEqual(NOT_FOUND);
    expect(await remove(theirs)).toEqual(NOT_FOUND);
    expect(await remove((await list()).items[0].id)).toMatchObject({ status: 200 });
    expect([await blocked(CALLER), await blocked(CALLER, b), await entries(b), await audits(b)]).toEqual([false, true, [{ ...staff(CALLER), source: 'voice', created_by: null }], []]);
  });

  it('roles, permissions, a forged request, an API key and each switch: refused, and nothing changes', async () => {
    const id = await newCall({ contact: true }), entry = await newEntry(CALLER), before = await entries();
    const viewer = a.users.viewer;
    for (const answer of [await add({ call_id: id }, viewer), await add({ phone: `+${OTHER}` }, viewer), await ask(viewer, 'GET'), await remove(entry, viewer)]) expect(answer.status).toBe(403);
    // Not past the route either: the database refuses.
    for (const role of ['agent', 'viewer'] as const) {
      const who = member(a.users[role], role);
      await expect(addPhoneToDnc(who, `+${OTHER}`), role).rejects.toThrow(/row-level security/);
      await expect(removeFromDnc(who, entry), role).rejects.toMatchObject({ code: 'not_found' });
      expect((await listDncEntries(who, 0)).items, role).toEqual([]);
    }
    await expect(addCallToDnc(member(viewer, 'viewer'), id)).rejects.toThrow(/row-level security/);
    for (const options of [{ omitCsrf: true }, { origin: 'https://other.example' }])
      for (const answer of [await add({ call_id: id }, a.users.admin, options), await add({ phone: `+${OTHER}` }, a.users.admin, options), await remove(entry, a.users.admin, undefined, options)]) expect(answer.status).toBe(403);
    const key = 'bdx_test_not_a_session';
    expect((await answerOf('GET', apiKeyRequest(key, 'GET', '/api/voice/dnc'))).status).toBe(401);
    expect((await answerOf('POST', apiKeyRequest(key, 'POST', '/api/voice/dnc', { phone: `+${OTHER}` }))).status).toBe(401);
    expect((await answerOf('DELETE', apiKeyRequest(key, 'DELETE', `/api/voice/dnc/${entry}`, { asked_again: true }), entry)).status).toBe(401);
    for (const off of ['VOICE_LINES_ENABLED', 'VOICE_AGENT_ENABLED']) {
      vi.stubEnv(off, '');
      for (const answer of [await add({ call_id: id }), await add({ phone: `+${OTHER}` }), await ask(a.users.admin, 'GET'), await remove(entry)]) expect(answer, off).toEqual(NOT_FOUND);
      vi.stubEnv(off, 'true');
    }
    expect([await entries(), await audits()]).toEqual([before, []]);
  });

  it('each way of adding has its own permission: calls taken from admins leave them the typed number, and the other way round', async () => {
    const id = await newCall({ contact: true });
    const only = async (permission: string) => {
      await q('DELETE FROM role_permission_restrictions WHERE account_id = $1', [a.accountId]);
      await q("INSERT INTO role_permission_restrictions(account_id, role, permission, created_by) VALUES($1, 'admin', $2, $3)", [a.accountId, permission, a.users.owner.userId]);
    };
    await only('voice.use');
    expect([(await add({ call_id: id })).status, (await add({ phone: `+${CALLER}` })).status]).toEqual([403, 200]);
    await only('voice.settings');
    expect([(await add({ call_id: id })).status, (await add({ phone: `+${OTHER}` })).status]).toEqual([200, 403]);
    expect((await entries()).map((row) => row.phone_number)).toEqual([CALLER, CONTACT]);
  });

  it('the call page says whether the number is on the list, to an agent too, and nothing while the switch is off', async () => {
    const id = await newCall({ contact: true }), agent = member(a.users.agent, 'agent');
    const mark = async () => (await voiceCallDetail(agent, id)).do_not_call;
    const seen = [await mark()];
    const entry = await newEntry(CONTACT);
    seen.push(await mark());
    await q('UPDATE voice_dnc_entries SET erased_at = now() WHERE id = $1', [entry]);
    seen.push(await mark());
    await q('UPDATE voice_dnc_entries SET removed_at = now() WHERE id = $1', [entry]);
    await newEntry(CONTACT, { t: b });
    seen.push(await mark());
    expect(seen).toEqual([false, true, true, false]);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(await mark()).toBeNull();
  });

  describe('at the same moment', () => {
    it('two members add one number, by call and typed: one entry', async () => {
      const id = await newCall({ phone: CALLER });
      const answers = await Promise.all([add({ call_id: id }), add({ call_id: id }, a.users.owner), add({ phone: `+${CALLER}` }), add({ phone: `+${CALLER}` }, a.users.owner)]);
      expect(answers).toEqual([LISTED, LISTED, LISTED, LISTED]);
      expect([(await entries()).length, (await audits()).length]).toEqual([1, 1]);
    });

    it('the caller asks for no more calls: this one gives way, so the post of the call is never the one that fails', async () => {
      const id = await newCall({ phone: CALLER });
      // As ingest.ts: the call, then the number. Without the short wait PostgreSQL would end one of the two after a second.
      const wish = `INSERT INTO voice_dnc_entries(account_id, phone_number, source, call_id) VALUES('${a.accountId}', '${CALLER}', 'voice', '${id}') ON CONFLICT DO NOTHING`;
      expect(await whileHeld([`SELECT 1 FROM voice_calls WHERE id = '${id}' FOR UPDATE`], () => add({ call_id: id }), [wish])).toEqual(LISTED);
      expect((await entries()).map((row) => [row.phone_number, row.source, row.call_id])).toEqual([[CALLER, 'voice', id]]);
    });

    it('a call that stays locked: "list_busy" after two short waits, and nothing is kept', async () => {
      const id = await newCall({ phone: CALLER });
      const answer = await whileHeld([`SELECT 1 FROM voice_calls WHERE id = '${id}' FOR UPDATE`], () => add({ call_id: id }), ['SELECT pg_sleep(3)']);
      expect(answer).toEqual(refused(409, 'list_busy'));
      expect([await entries(), await audits()]).toEqual([[], []]);
    });

    it('the call is deleted: not found, and nothing is kept', async () => {
      const id = await newCall({ phone: CALLER });
      expect(await whileHeld([`DELETE FROM voice_calls WHERE id = '${id}'`], () => add({ call_id: id }))).toEqual(NOT_FOUND);
      expect([await entries(), await audits()]).toEqual([[], []]);
    });

    it('an admin takes the number off while its contact is erased: whichever is first, the workspace sees nothing and no removed entry is left', async () => {
      const person = await newContact(`+${CALLER}`), id = await newEntry(CALLER, { call: await newCall({ contact: person }) });
      const counts = await whileHeld([`UPDATE voice_dnc_entries SET removed_at = now() WHERE id = '${id}'`], () => erase(person));
      expect(counts).toMatchObject({ doNotCallKept: 0, doNotCallRemoved: 1 });
      expect(await entries()).toEqual([]);
      const again = await newContact(`+${CALLER}`), second = await newEntry(CALLER);
      expect(await whileHeld([`UPDATE voice_dnc_entries SET erased_at = now() WHERE id = '${second}'`], () => remove(second))).toEqual(NOT_FOUND);
      expect(await erase(again)).toMatchObject({ doNotCallKept: 0, doNotCallRemoved: 0 });
      expect([await blocked(CALLER), await audits()]).toEqual([true, []]);
    });

    it('wishes in calls, members, an erasure and the clean-up together: nothing gets stuck or fails, and no erased number is shown', async () => {
      for (let round = 0; round < 8; round++) {
        const person = await newContact(`+${CALLER}`), known = await newCall({ contact: person }), unknown = await newCall({ phone: CALLER });
        await newEntry(CALLER, { removedDays: 366, call: known });
        await newEntry(OTHER, { removedDays: 366 });
        const wish = (id: string) => withTenant({ accountId: a.accountId, role: 'owner' }, async (tx) => {
          const [call] = await tx.$queryRaw<{ id: string; account_id: string; channel: 'pstn' }[]>`SELECT id::text, account_id::text, channel FROM voice_calls WHERE id = ${id}::uuid FOR UPDATE`;
          return call ? listCaller(tx, call as Parameters<typeof listCaller>[1], 'voice', false) : null;
        }, getWorkerPrisma());
        const [erased, , , , ...answers] = await Promise.all([erase(person), sweepVoiceData(a.accountId), wish(known), wish(unknown), add({ call_id: known }), add({ call_id: unknown }, a.users.owner)]);
        expect(erased).toMatchObject({ voiceCalls: 2, contacts: 1 });
        for (const answer of answers) expect([200, 404, 409]).toContain(answer.status);
        // What was added before the erasure is hidden, and nothing could be added after it.
        expect([(await list()).items, (await entries()).filter((row) => !row.hidden || row.removed)]).toEqual([[], []]);
        await q('DELETE FROM voice_dnc_entries WHERE account_id = $1', [a.accountId]);
        await q('DELETE FROM auth_rate_limits');
      }
    });
  });

  describe('what becomes of an entry', () => {
    it('erasing the contact keeps the number blocked, hidden and without its call; removed entries go, and nobody else is touched', async () => {
      const person = await newContact(`+${CALLER}`), call = await newCall({ contact: person });
      await newEntry(CALLER, { call, removedDays: 2 });
      await newEntry(CALLER, { call });
      const other = await newEntry(OTHER), othersOld = await newEntry(OTHER, { removedDays: 2 }), theirs = await newEntry(CALLER, { t: b });
      expect(await erase(person)).toMatchObject({ contacts: 1, voiceCalls: 1, doNotCallKept: 1, doNotCallRemoved: 1 });
      expect((await entries()).filter((row) => row.phone_number === CALLER)).toEqual([{ ...staff(CALLER), source: 'voice', created_by: null, hidden: true }]);
      expect([await blocked(CALLER), (await list()).items.map((item: { id: string }) => item.id)]).toEqual([true, [other]]);
      expect((await q('SELECT id::text FROM voice_dnc_entries WHERE id = ANY($1::uuid[]) AND erased_at IS NULL', [[other, othersOld, theirs]])).length).toBe(3);
      const [audit] = await q<{ metadata: object }>("SELECT metadata FROM audit_logs WHERE account_id = $1 AND action = 'contact.erased'", [a.accountId]);
      expect(audit.metadata).toMatchObject({ doNotCallKept: 1, doNotCallRemoved: 1 });
      expect(JSON.stringify(audit)).not.toContain(CALLER.slice(2));
      // The person phones again: the number still counts, and the workspace may add it again without learning why nothing appears.
      const next = await newCall({ phone: CALLER });
      expect(await add({ call_id: next })).toEqual(LISTED);
      expect((await voiceCallDetail(member(a.users.admin, 'admin'), next)).do_not_call).toBe(true);
    });

    it('erasing finds a number typed by a member, one in the other spelling, and one the contact had before; also while the switch is off', async () => {
      const person = await newContact(`+910${CALLER.slice(2)}`), call = await newCall({ contact: person });
      await add({ phone: `+${CALLER}` });
      await newEntry(OTHER, { call });
      // Removed before, and once without that call: found by the number.
      await newEntry(OTHER, { removedDays: 1 });
      vi.stubEnv('VOICE_LINES_ENABLED', ''); vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect(await erase(person)).toMatchObject({ doNotCallKept: 2, doNotCallRemoved: 1 });
      expect((await entries()).map((row) => [row.phone_number, row.hidden, row.removed]).sort()).toEqual([[CALLER, true, false], [OTHER, true, false]]);
    });

    it('a contact without a number, or with one too short, takes nothing off or away', async () => {
      await newEntry(CALLER); await newEntry(OTHER, { removedDays: 1 });
      const before = await entries();
      for (const person of [await newContact('', 'none@example.invalid'), await newContact('12345', 'short@example.invalid')])
        expect(await erase(person)).toMatchObject({ contacts: 1, doNotCallKept: 0, doNotCallRemoved: 0 });
      expect(await entries()).toEqual(before);
    });

    it('erasing leaves a number alone that another contact has now, but for the link to the call that goes', async () => {
      // The first contact had the number before; it came to the second one, who asked for no more calls too.
      const FRESH = '919800000005', first = await newContact(`+${CALLER}`), firstCalls = [await newCall({ contact: first }), await newCall({ contact: first })];
      await newEntry(CALLER, { call: firstCalls[0], removedDays: 1 });
      await newEntry(OTHER, { call: firstCalls[1] });
      await q('UPDATE contacts SET phone = $2 WHERE id = $1', [first, `+${FRESH}`]);
      const second = await newContact(`+${CALLER}`), secondCall = await newCall({ contact: second });
      await newContact(OTHER.replace(/^91/, '910'));
      await newEntry(CALLER, { call: secondCall });
      await newEntry(FRESH, { call: firstCalls[1] });
      expect(await erase(first)).toMatchObject({ voiceCalls: 2, doNotCallKept: 1, doNotCallRemoved: 0 });
      const seen = (phone_number: string, over: Partial<Entry> = {}): Entry => ({ phone_number, source: 'voice', call_id: null, created_by: null, removed: false, hidden: false, ...over });
      expect(await entries()).toEqual([seen(CALLER, { removed: true }), seen(OTHER), seen(CALLER, { call_id: secondCall }), seen(FRESH, { hidden: true })]);
      expect((await list()).items.map((item: { phone_number: string }) => item.phone_number).sort()).toEqual([CALLER, OTHER]);
      // When the second one is erased, the number is nobody's: hidden, and its old proof goes.
      expect(await erase(second)).toMatchObject({ doNotCallKept: 1, doNotCallRemoved: 1 });
    });

    it('a complaint outlives the erasure and the clean-up, without its call', async () => {
      const person = await newContact(`+${CALLER}`), call = await newCall({ contact: person });
      await q("INSERT INTO voice_complaints(account_id, kind, source, call_id, created_at) VALUES($1, 'privacy', 'caller', $2, now() - interval '900 days')", [a.accountId, call]);
      await erase(person);
      await sweepVoiceData(a.accountId);
      expect(await q('SELECT kind, call_id FROM voice_complaints WHERE account_id = $1', [a.accountId])).toEqual([{ kind: 'privacy', call_id: null }]);
    });

    it('merging changes no entry, and erasing the merged contact finds what came from the calls of both', async () => {
      const kept = await newContact(`+${CALLER}`), twin = await newContact('', 'twin@example.invalid');
      const calls = [await newCall({ contact: kept }), await newCall({ contact: twin })];
      await newEntry(CALLER, { call: calls[0] });
      await newEntry(OTHER, { call: calls[1] });
      const before = await entries();
      await withTenant(member(a.users.owner, 'owner'), (tx) => tx.$queryRaw`SELECT crm_merge_contacts(${kept}::uuid, ${twin}::uuid, true)`, getPrisma());
      expect(await entries()).toEqual(before);
      expect(await erase(kept)).toMatchObject({ voiceCalls: 2, doNotCallKept: 2 });
      expect((await list()).items).toEqual([]);
      expect([await blocked(CALLER), await blocked(OTHER)]).toEqual([true, true]);
    });

    it('deleting the call leaves the entry on the list, without the call', async () => {
      const call = await newCall({ phone: CALLER });
      await add({ call_id: call });
      await deleteVoiceCall(member(a.users.owner, 'owner'), call);
      expect(await entries()).toEqual([staff(CALLER)]);
      expect((await list()).items).toMatchObject([{ phone_number: CALLER, call_id: null }]);
    });

    it('the clean-up deletes a removed entry after 365 days, also a hidden one, and never one that counts, however old', async () => {
      await newEntry(CALLER, { removedDays: 366 });
      await newEntry(CALLER, { removedDays: 367, hidden: true });
      const kept = [await newEntry(CALLER, { removedDays: 364 }), await newEntry(OTHER), await newEntry(CONTACT, { hidden: true }), await newEntry(CALLER, { removedDays: 400, t: b })];
      vi.stubEnv('VOICE_LINES_ENABLED', ''); vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect(await sweepVoiceData(a.accountId)).toBe(2);
      expect((await q<{ id: string }>('SELECT id::text FROM voice_dnc_entries WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]])).map((row) => row.id).sort()).toEqual([...kept].sort());
      expect(await sweepVoiceData(a.accountId)).toBe(0);
      // More than one batch, in one run.
      await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source, removed_at) SELECT $1, (919700000000 + n)::text, 'voice', now() - interval '400 days' FROM generate_series(1, 250) n", [a.accountId]);
      expect(await sweepVoiceData(a.accountId)).toBe(250);
      expect(await entries()).toHaveLength(3);
    });
  });
});
