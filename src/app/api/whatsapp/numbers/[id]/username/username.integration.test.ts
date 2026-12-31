// A06 (107): a number's WhatsApp username on a real PostgreSQL, through the real routes with real sessions, CSRF and RLS. Only Meta is a stub.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

import { GET as listNumbers } from '../../route';
import { GET, PUT } from './route';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
const q = (sql: string, params: unknown[] = []) => fixtureOwnerPool().query(sql, params);
const TOKEN = 'username-test-token';
const RAW = 'raw words of Meta';

type Answer = { status?: number; body: unknown } | Error;
const refused = (code: number, subcode?: number, status = 400): Answer => ({ status, body: { error: { message: RAW, code, error_subcode: subcode, error_data: { details: RAW } } } });

describe.skipIf(!databases)('[TEN-01][SEC-03] WhatsApp username (A06 107)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  /** What Meta answers: each read takes the next of `reads` (the last one stays), a change takes `write`. */
  let reads: Answer[], write: Answer, suggestions: Answer;
  let calls: { method: string; url: string; body: unknown; token: string | null }[];
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

  const path = (id: string) => `/api/whatsapp/numbers/${id}/username`;
  const answer = async (response: Response) => {
    const text = await response.text();
    for (const secret of [TOKEN, RAW]) expect(text).not.toContain(secret);
    return { status: response.status, body: JSON.parse(text) };
  };
  const get = async (user = owner, id = a.whatsappConfigId) => answer(await callRoute(GET, await signedRequest(user, 'GET', path(id)), { id }));
  const put = async (body: unknown, user = owner, id = a.whatsappConfigId) => answer(await callRoute(PUT, await signedRequest(user, 'PUT', path(id), body), { id }));
  const audits = async () => (await q("SELECT user_id::text AS by, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='whatsapp.username.requested'", [a.accountId])).rows;
  const writes = () => calls.filter((c) => c.method === 'POST');

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'uname' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_USERNAME_ENABLED', 'true');
    reads = [{ body: { username: 'old.shop', status: 'approved' } }];
    write = { body: { status: 'reserved' } };
    suggestions = { body: { data: [{ username_suggestions: ['my.shop', 'My.Shop', 'old.shop', 'not ok', 'my_shop'] }] } };
    calls = [];
    logged.mockClear();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url: String(url), body: init.body ? JSON.parse(String(init.body)) : null, token: new Headers(init.headers).get('authorization') });
      const next = method === 'POST' ? write : String(url).endsWith('/username_suggestions') ? suggestions : reads.length > 1 ? reads.shift()! : reads[0];
      if (next instanceof Error) throw next;
      return typeof next.body === 'string' ? new Response(next.body, { status: next.status ?? 200 }) : Response.json(next.body, { status: next.status ?? 200 });
    });
    for (const side of [pair.a, pair.b]) {
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2, coexistence_onboarded_at=NULL WHERE id=$1", [side.whatsappConfigId, encrypt(TOKEN)]);
    }
    await q("DELETE FROM audit_logs WHERE account_id=$1 AND action='whatsapp.username.requested'", [a.accountId]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('answers 404 not_available while the switch is off, and the list does not offer it', async () => {
    const offered = async (user: FixtureUser) =>
      (await answer(await callRoute(listNumbers, await signedRequest(user, 'GET', '/api/whatsapp/numbers')))).body.numbers.find((n: { id: string }) => n.id === a.whatsappConfigId).username;
    expect(await offered(viewer)).toBe(true);
    for (const value of ['', 'TRUE']) {
      vi.stubEnv('WHATSAPP_USERNAME_ENABLED', value);
      expect(await get()).toEqual({ status: 404, body: { error: 'not_available', code: 'not_available' } });
      expect((await put({ username: 'my.shop' })).body.code).toBe('not_available');
      expect(await offered(owner)).toBeUndefined();
    }
    expect(calls).toEqual([]);
  });

  it('every member reads the name; only admins get suggestions, and Meta is asked for them only then', async () => {
    const base = { username: 'old.shop', state: 'active', managed_in_app: false };
    for (const user of [owner, admin]) expect(await get(user)).toEqual({ status: 200, body: { ...base, suggestions: ['my.shop', 'my_shop'] } });
    calls = [];
    for (const user of [agent, viewer]) expect(await get(user)).toEqual({ status: 200, body: { ...base, suggestions: [] } });
    expect(calls).toHaveLength(2);
    expect(calls[0].token).toBe(`Bearer ${TOKEN}`);
    reads = [{ body: {} }];
    expect((await get(viewer)).body).toMatchObject({ username: null, state: 'none' });
    // Suggestions are only a help.
    suggestions = refused(10);
    expect(await get()).toMatchObject({ status: 200, body: { state: 'none', suggestions: [] } });
  });

  it('an admin reserves a name: asked once, small letters, audited without the name', async () => {
    expect(await put({ username: ' @My.Shop' }, admin)).toEqual({ status: 200, body: { username: 'my.shop', state: 'reserved', managed_in_app: false, suggestions: [] } });
    expect(calls).toEqual([{ method: 'POST', url: expect.stringMatching(/^https:\/\/graph\.facebook\.com\/v[\d.]+\/[^/]+\/username$/), body: { username: 'my.shop' }, token: `Bearer ${TOKEN}` }]);
    expect(await audits()).toEqual([{ by: admin.userId, resource_id: a.whatsappConfigId, metadata: {} }]);
  });

  it('refuses agents, viewers and a request without CSRF', async () => {
    for (const user of [agent, viewer]) expect((await put({ username: 'my.shop' }, user)).status).toBe(403);
    const bare = new Request(`http://localhost${path(a.whatsappConfigId)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"username":"my.shop"}' });
    const signed = await signedRequest(owner, 'PUT', path(a.whatsappConfigId), { username: 'my.shop' });
    const headers = new Headers(signed.headers);
    headers.delete('x-csrf-token');
    expect((await callRoute(PUT, new Request(signed.url, { method: 'PUT', headers, body: '{"username":"my.shop"}' }), { id: a.whatsappConfigId })).status).toBe(403);
    expect((await callRoute(PUT, bare, { id: a.whatsappConfigId })).status).toBe(401);
    expect(calls).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it("another workspace's number, an unknown and a wrong id are not found", async () => {
    for (const id of [pair.b.whatsappConfigId, '00000000-0000-4000-8000-000000000000', 'x']) {
      expect(await get(owner, id), id).toEqual({ status: 404, body: { error: 'not_found', code: 'not_found' } });
      expect((await put({ username: 'my.shop' }, owner, id)).body.code, id).toBe('not_found');
    }
    expect(calls).toEqual([]);
  });

  it('a member who may not work on the number does not find it', async () => {
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
    expect((await get(agent)).body.code).toBe('not_found');
    expect((await get(viewer)).status).toBe(200);
  });

  it('a removed number asks to be connected again, a number in the phone app is left to the app', async () => {
    await q("UPDATE whatsapp_config SET coexistence_onboarded_at=now() WHERE id=$1", [a.whatsappConfigId]);
    expect(await get()).toEqual({ status: 200, body: { username: null, state: null, managed_in_app: true, suggestions: [] } });
    expect(await put({ username: 'my.shop' })).toMatchObject({ status: 422, body: { code: 'phone_app' } });
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [a.whatsappConfigId]);
    expect(await get()).toMatchObject({ status: 409, body: { code: 'disconnected' } });
    expect(await put({ username: 'my.shop' })).toMatchObject({ status: 409, body: { code: 'disconnected' } });
    expect(calls).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it('a number that left the phone app is asked for at Meta again, until it is connected with the app once more', async () => {
    const event = (name: string, at: string, connected: string) => q(`UPDATE whatsapp_config SET coexistence_onboarded_at=now() - interval '3 days',
      meta_account_event=$2, meta_account_event_at=now() - $3::interval, connected_at=now() - $4::interval WHERE id=$1`, [a.whatsappConfigId, name, at, connected]);
    try {
      for (const name of ['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED']) {
        await event(name, '1 day', '3 days');
        expect(await get(), name).toMatchObject({ status: 200, body: { username: 'old.shop', managed_in_app: false } });
        expect(await put({ username: 'my.shop' }), name).toMatchObject({ status: 200, body: { username: 'my.shop' } });
      }
      calls = [];
      for (const [name, at, connected] of [['PARTNER_REMOVED', '2 days', '1 day'], ['ACCOUNT_RESTRICTION', '1 day', '3 days']]) {
        await event(name, at, connected);
        expect((await get()).body.managed_in_app, name).toBe(true);
        expect((await put({ username: 'my.shop' })).body.code, name).toBe('phone_app');
      }
      expect(calls).toEqual([]);
    } finally {
      await q('UPDATE whatsapp_config SET meta_account_event=NULL, meta_account_event_at=NULL WHERE id=$1', [a.whatsappConfigId]);
    }
  });

  it('refuses a wrong body before Meta is asked', async () => {
    for (const [username, reason] of [['ab', 'length'], ['my shop', 'characters'], ['shop.com', 'domain'], ['www.shop', 'www'], ['a..b', 'dots'], ['123', 'letter']]) {
      expect(await put({ username }), username).toMatchObject({ status: 400, body: { code: 'invalid_username', reason } });
    }
    for (const body of [{}, null, { username: 5 }, { username: 'my.shop', transfer_action: 'force_transfer' }]) expect(await put(body)).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(await put({ username: 'a'.repeat(2000) })).toMatchObject({ status: 413, body: { code: 'too_large' } });
    expect(calls).toEqual([]);
  });

  it.each([
    [147001, undefined, 'taken'], [100, undefined, 'invalid_username'], [10, undefined, 'no_permission'], [33, undefined, 'number_unknown'], [100, 33, 'number_unknown'],
    [147002, undefined, 'limit_too_low'], [147003, undefined, 'linked_page'], [147004, undefined, 'linked_instagram'], [147005, undefined, 'other_number'],
    [147006, undefined, 'phone_app'], [147007, undefined, 'other_reserved'], [130429, 2655131, 'too_many_changes'], [130429, undefined, 'busy'],
    [133010, undefined, 'not_registered'], [190, undefined, 'reconnect'], [999999, undefined, 'refused'],
  ])('Meta refuses with %s (%s): %s, asked once, nothing read again', async (code, subcode, expected) => {
    write = refused(code, subcode);
    expect(await put({ username: 'my.shop' }, admin)).toEqual({ status: 422, body: { error: expected, code: expected } });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(new RegExp(`${RAW}|${TOKEN}|my\\.shop`));
  });

  describe('no clear answer', () => {
    const unclear: [string, Answer][] = [
      ['a timeout', new DOMException('late', 'TimeoutError') as unknown as Error], ['a lost connection', new TypeError('fetch failed')],
      ['a 500', { status: 500, body: {} }], ['a temporary fault', refused(2, undefined, 503)], ['a page that is no JSON', { body: '<html>' }], ['yes without a state', { body: { success: true } }],
    ];
    it.each(unclear)('%s: reads the name again, never sends it again', async (_name, what) => {
      write = what;
      reads = [{ body: { username: 'my.shop', status: 'approved' } }];
      expect(await put({ username: 'my.shop' })).toMatchObject({ status: 200, body: { username: 'my.shop', state: 'active' } });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);

      reads = [{ body: { username: 'old.shop', status: 'approved' } }];
      expect(await put({ username: 'my.shop' }, admin)).toEqual({ status: 502, body: { error: 'unclear', code: 'unclear', username: 'old.shop', state: 'active' } });
      reads = [new TypeError('fetch failed')];
      expect(await put({ username: 'my.shop' }, admin)).toEqual({ status: 502, body: { error: 'unclear', code: 'unclear' } });
      expect(writes()).toHaveLength(3);
      expect(await audits()).toHaveLength(3);
    });
  });

  it('a read that fails has its own codes too', async () => {
    for (const [what, status, code] of [
      [refused(190), 422, 'reconnect'], [refused(10), 422, 'no_permission'], [refused(133010), 422, 'not_registered'], [refused(4), 422, 'busy'],
      [refused(100), 502, 'read_failed'], [refused(999999), 502, 'read_failed'], [{ status: 500, body: {} }, 502, 'read_failed'], [new TypeError('fetch failed'), 502, 'read_failed'], [{ body: '<html>' }, 502, 'read_failed'],
    ] as [Answer, number, string][]) {
      reads = [what];
      expect(await get(viewer)).toEqual({ status, body: { error: code, code } });
    }
    reads = [refused(147006)];
    expect((await get(viewer)).body).toMatchObject({ managed_in_app: true });
  });
});
