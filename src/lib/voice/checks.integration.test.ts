// ca3-f on PostgreSQL through the real routes, sessions and roles: the weekly check sheet. Which 20 calls stand on it, who sees and checks which,
// and that another workspace's call, a hidden one and one that does not exist give the same answer.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type SignedRequestOptions, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q } from '@/test/tenancy/voice';
import { checkSheet, saveCheck, weekStart, type CheckInput, type CheckSheet } from './checks';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const DAY = 86_400_000, CALLER = '919800000001';
const NOT_FOUND = { status: 404, body: { error: 'not_found', code: 'not_found' } };
const FOUND: CheckInput = { opening_ok: true, task: 'done', asked: 4, captured: 3, written: 2, written_right: 1, opt_out: 'none' };

describe.skipIf(!fixtureDatabaseUrls())('the weekly check sheet on PostgreSQL (ca3-f)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const logged: string[] = [];
  const both = () => [a.accountId, b.accountId];

  async function ask(user: FixtureUser, method: 'GET' | 'PUT', id?: string, body?: unknown, options?: SignedRequestOptions) {
    const request = await signedRequest(user, method, `/api/voice/checks${id === undefined ? '' : `/${id}`}`, body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const mod = await (id === undefined ? import('@/app/api/voice/checks/route') : import('@/app/api/voice/checks/[id]/route'));
    const response = await callRoute((mod as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request, id === undefined ? {} : { id });
    // Any reply shape: the tests assert the fields.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: await response.json() as any };
  }
  const save = (id: string, change: object = {}, user = a.users.agent, options?: SignedRequestOptions) => ask(user, 'PUT', id, { ...FOUND, ...change }, options);
  const sheet = async (user = a.users.agent): Promise<CheckSheet> => {
    const answer = await ask(user, 'GET');
    expect(answer.status).toBe(200);
    return answer.body;
  };
  const ids = async (user?: FixtureUser) => (await sheet(user)).calls.map((call) => call.id);
  /** A moment `days` after the Monday of last week, India time. */
  const lastWeek = (days: number) => new Date(weekStart(new Date()).getTime() + (days - 7) * DAY);
  /** An answered, confirmed phone call with a chat, so an agent sees it. By default in the middle of last week. */
  const newCall = async (over: Record<string, unknown> = {}, at = lastWeek(3), t = a) => {
    const row = { account_id: t.accountId, channel: 'pstn', direction: 'inbound', status: 'completed', livekit_call_id: `app_${randomUUID()}`, max_call_seconds: 300, contact_id: t.contactId,
      conversation_id: t.conversationId, started_at: at, answered_at: at, ended_at: new Date(at.getTime() + 60_000), provider_confirmed_at: at, ...over };
    return (await q<{ id: string }>(`INSERT INTO voice_calls(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text`, Object.values(row)))[0].id;
  };
  const newCalls = async (n: number) => { const made: string[] = []; for (let i = 0; i < n; i++) made.push(await newCall()); return made; };
  const stored = () => q('SELECT call_id::text, checked_by::text, opening_ok, task, asked, captured, written, written_right, opt_out FROM voice_call_checks WHERE account_id = ANY($1::uuid[])', [both()]);

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voicechecks' })); }, 120_000);
  beforeEach(async () => {
    logged.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED']) vi.stubEnv(name, 'true');
    for (const table of ['voice_calls', 'voice_settings', 'role_permission_restrictions']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [both()]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants(both());
    await closeFixture();
    await disconnectDatabases();
  });

  it('gives a call without a name or a number, saves a check in the name of the member, and a correction in the name of the next', async () => {
    const at = lastWeek(3), id = await newCall({}, at);
    await q('INSERT INTO voice_settings(account_id, retention_days) VALUES($1, 30)', [a.accountId]);
    const call = { id, direction: 'inbound', started_at: at.toISOString(), duration_seconds: 60, agent: null, words_until: new Date(at.getTime() + 30 * DAY).toISOString(), words_gone: false };
    const monday = new Date(lastWeek(0).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    expect(await sheet()).toEqual({ week: monday, retention_days: 30, calls: [{ ...call, check: null }] });
    expect(await save(id)).toEqual({ status: 200, body: { check: { ...FOUND, checked_at: expect.any(String) } } });
    expect(await stored()).toEqual([{ call_id: id, checked_by: a.users.agent.userId, ...FOUND }]);
    const change = { opening_ok: false, task: 'not_done', asked: 20, captured: 0, written: 0, written_right: 0, opt_out: 'missed' };
    expect((await save(id.toUpperCase(), change, a.users.admin)).status).toBe(200);
    expect(await stored()).toEqual([{ call_id: id, checked_by: a.users.admin.userId, ...change }]);
    expect((await sheet()).calls).toEqual([{ ...call, check: { ...change, checked_at: expect.any(String) } }]);
    expect(logged.join('\n')).not.toContain(id);
  });

  it('says when the keeping time of the words is over', async () => {
    await q('INSERT INTO voice_settings(account_id, retention_days) VALUES($1, 7)', [a.accountId]);
    await newCall({}, lastWeek(0));
    expect((await sheet()).calls[0].words_gone).toBe(true);
  });

  it('chooses the same 20 for everyone and on every load', async () => {
    const made = await newCalls(25), { week, calls } = await sheet(), first = calls.map((call) => call.id);
    // By chance, which nobody can steer: the first 20 of the md5 of the call and its week.
    const place = (id: string) => createHash('md5').update(id + week).digest('hex');
    expect(first).toEqual([...made].sort((x, y) => (place(x) < place(y) ? -1 : 1)).slice(0, 20));
    expect(await ids()).toEqual(first);
    expect(await ids(a.users.owner)).toEqual(first);
    // Nobody picks one that was not chosen.
    const other = made.find((id) => !first.includes(id))!;
    expect(await save(other)).toEqual(NOT_FOUND);
    expect(await stored()).toEqual([]);
  });

  it('a deleted call makes room for the next one, and the others keep their place and their check', async () => {
    await newCalls(22);
    const first = await ids(), [gone, checked] = [first[4], first[19]];
    for (const id of [gone, checked]) expect((await save(id)).status).toBe(200);
    await q('DELETE FROM voice_calls WHERE id = $1', [gone]);
    const after = await sheet(), rest = first.filter((id) => id !== gone);
    expect(after.calls).toHaveLength(20);
    expect(after.calls.map((call) => call.id).filter((id) => rest.includes(id))).toEqual(rest);
    expect(after.calls.filter((call) => call.check).map((call) => call.id)).toEqual([checked]);
    expect(await save(gone)).toEqual(NOT_FOUND);
  });

  it('a call that is confirmed later never pushes a checked one off the sheet', async () => {
    const early = await newCalls(20);
    for (const id of early) expect((await saveCheck({ ...a.users.agent.context, userId: a.users.agent.userId }, id, FOUND)).task).toBe('done');
    const before = await ids(), late = await newCalls(12);
    expect(await ids()).toEqual(before);
    expect(await save(late[0])).toEqual(NOT_FOUND);
    expect((await save(before[19], { asked: 5 })).status).toBe(200);
  });

  it.each([['new check', false], ['correction', true]])('a call deleted while its %s is being saved is not found', async (_, checked) => {
    const id = await newCall();
    if (checked) expect((await save(id)).status).toBe(200);
    const db = await fixtureOwnerPool().connect();
    try {
      await db.query('BEGIN');
      await db.query('DELETE FROM voice_calls WHERE id = $1', [id]);
      const going = save(id, { asked: 7 });
      // The save has found the call and waits for the delete.
      await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO voice_call_checks%'")).toHaveLength(1),
        { timeout: 15_000, interval: 50 });
      await db.query('COMMIT');
      expect(await going).toEqual(NOT_FOUND);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    expect(await stored()).toEqual([]);
  });

  it('leaves out browser tests and calls that were not answered or not confirmed, and refuses a check of them', async () => {
    const good = await newCall();
    const out = [await newCall({ channel: 'web_test', started_by: a.users.agent.userId }), await newCall({ status: 'missed', answered_at: null }), await newCall({ provider_confirmed_at: null }),
      await newCall({ channel: 'whatsapp' }), await newCall({}, new Date())];
    expect(await ids(a.users.owner)).toEqual([good]);
    for (const id of out) expect(await save(id, {}, a.users.owner), id).toEqual(NOT_FOUND);
    expect(await stored()).toEqual([]);
  });

  it('runs from Monday 00:00 to Sunday 24:00 in India', async () => {
    const at = (when: string) => newCall({}, new Date(when)), ctx = { ...a.users.owner.context, userId: a.users.owner.userId };
    const before = await at('2027-01-03T18:29:59.999Z'), first = await at('2027-01-03T18:30:00Z'), last = await at('2027-01-10T18:29:59.999Z'), next = await at('2027-01-10T18:30:00Z');
    const shown = async (now: string) => { const { week, calls } = await checkSheet(ctx, new Date(now)); return [week, ...calls.map((call) => call.id).sort()]; };
    expect(await shown('2027-01-10T18:30:00Z')).toEqual(['2027-01-04', ...[first, last].sort()]);
    expect(await shown('2027-01-17T18:29:59Z')).toEqual(['2027-01-04', ...[first, last].sort()]);
    expect(await shown('2027-01-10T18:29:59Z')).toEqual(['2026-12-28', before]);
    // Not before its week is over; and a page left open over the end of the week can still save.
    await expect(saveCheck(ctx, first, FOUND, new Date('2027-01-10T18:29:59Z'))).rejects.toMatchObject({ code: 'not_found' });
    for (const [id, now] of [[first, '2027-01-10T18:30:00Z'], [last, '2027-01-17T18:30:00Z'], [next, '2027-01-17T18:30:00Z']])
      expect(await saveCheck(ctx, id, FOUND, new Date(now))).toMatchObject(FOUND);
  });

  it("another workspace's call, one the member may not see and one that does not exist are the same answer", async () => {
    const mine = await newCall(), hidden = await newCall({ conversation_id: null, contact_id: null, remote_phone: CALLER }), theirs = await newCall({}, lastWeek(3), b);
    expect(await ids()).toEqual([mine]);
    expect((await ids(a.users.admin)).sort()).toEqual([mine, hidden].sort());
    expect(JSON.stringify(await sheet(a.users.admin))).not.toContain(CALLER);
    expect(await ids(b.users.owner)).toEqual([theirs]);
    for (const id of [hidden, theirs, randomUUID(), 'x']) expect(await save(id), id).toEqual(NOT_FOUND);
    expect(await save(theirs, {}, a.users.owner)).toEqual(NOT_FOUND);
    expect(await stored()).toEqual([]);
    expect((await save(hidden, {}, a.users.admin)).status).toBe(200);
  });

  it('takes only its codes and counts within bounds', async () => {
    const id = await newCall();
    const wrong = [{ opening_ok: 'yes' }, { opening_ok: null }, { task: 'maybe' }, { opt_out: 'yes' }, { asked: 21 }, { asked: -1, captured: 0 }, { asked: 4.5 }, { asked: '4' }, { captured: 5 },
      { written: 21 }, { written_right: 3 }, { written_right: undefined }, { checked_by: a.users.owner.userId }, { note: 'words' }];
    for (const change of wrong) expect(await save(id, change), JSON.stringify(change)).toEqual({ status: 400, body: { error: 'invalid', code: 'invalid' } });
    expect(await stored()).toEqual([]);
    expect((await save(id, { asked: 20, captured: 20, written: 20, written_right: 20 })).status).toBe(200);
  });

  it('needs an agent with voice.review, the origin of the app, and both switches', async () => {
    const id = await newCall();
    const refused = async (user: FixtureUser, status: number, options?: SignedRequestOptions) => expect((await save(id, {}, user, options)).status).toBe(status);
    expect((await ask(a.users.viewer, 'GET')).status).toBe(403);
    await refused(a.users.viewer, 403);
    for (const options of [{ omitCsrf: true }, { origin: 'https://other.example' }]) await refused(a.users.agent, 403, options);
    await q("INSERT INTO role_permission_restrictions(account_id, role, permission, created_by) VALUES($1, 'agent', 'voice.review', $2)", [a.accountId, a.users.owner.userId]);
    expect((await ask(a.users.agent, 'GET')).status).toBe(403);
    await refused(a.users.agent, 403);
    for (const off of ['VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED']) {
      vi.stubEnv(off, '');
      expect(await ask(a.users.owner, 'GET'), off).toEqual(NOT_FOUND);
      expect(await save(id, {}, a.users.owner), off).toEqual(NOT_FOUND);
      vi.stubEnv(off, 'true');
    }
    expect(await stored()).toEqual([]);
    await refused(a.users.owner, 200);
  });
});
