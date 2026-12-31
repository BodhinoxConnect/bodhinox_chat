// A06 (112): invites to be co-author on a real PostgreSQL, through the real route with real sessions, CSRF, RLS and rate limits. Only Meta is a stub.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

import { GET as status } from '../../../status/route';
import { GET, POST } from './route';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
const q = (sql: string, params: unknown[] = []) => fixtureOwnerPool().query(sql, params);
const TOKEN = 'collab-test-token';
const RAW = 'raw words of Meta';
const CAPTION = 'our summer launch';
const HOUR = 3_600_000;
const row = (media_id: string) => ({ media_id, media_owner_username: 'rose', caption: CAPTION, media_url: 'https://scontent.cdninstagram.com/1.jpg' });
const shown = (media_id: string) => ({ media_id, owner: 'rose', caption: CAPTION, picture_url: 'https://scontent.cdninstagram.com/1.jpg' });

type Answer = { status?: number; body: unknown } | Error;
const refused = (code: number, status = 400): Answer => ({ status, body: { error: { message: RAW, code } } });
const listed = (...ids: string[]): Answer => ({ body: { data: ids.map(row) } });

describe.skipIf(!databases)('[TEN-01][SEC-03] Instagram collaboration invites (A06 112)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let igA = '', igB = '';
  const seed = String(Date.now()).slice(-9);
  let read: Answer, write: Answer;
  let calls: { method: string; url: string; token: string | null }[];
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

  const path = (id: string) => `/api/instagram/accounts/${id}/collaboration-invites`;
  const answer = async (response: Response) => {
    const text = await response.text();
    for (const secret of [TOKEN, RAW]) expect(text).not.toContain(secret);
    return { status: response.status, body: JSON.parse(text) };
  };
  const get = async (user = owner, id = igA) => answer(await callRoute(GET, await signedRequest(user, 'GET', path(id)), { id }));
  const post = async (body: unknown, user = owner, id = igA) => answer(await callRoute(POST, await signedRequest(user, 'POST', path(id), body), { id }));
  const audits = async () => (await q("SELECT user_id::text AS by, action, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'instagram.collab_invite.%' ORDER BY created_at", [a.accountId])).rows;
  const code = (status: number, value: string) => ({ status, body: { error: value, code: value } });
  const YES = { media_id: '18078920227752107', accept: true };

  const addAccount = async (side: TenantFixture, igUserId: string) => (await q(
    `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,status,connection_kind,connected_by_user_id)
     VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],'active','unified',$4) RETURNING id::text`,
    [side.accountId, igUserId, encrypt(TOKEN), side.users.owner.userId])).rows[0].id as string;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'collab' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
    igA = await addAccount(pair.a, `71${seed}`);
    igB = await addAccount(pair.b, `72${seed}`);
  }, 120_000);
  beforeEach(async () => {
    for (const [key, value] of Object.entries({
      INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '1000000001', INSTAGRAM_APP_SECRET: 'collab-test-secret',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'collab-test-verify', INSTAGRAM_COLLAB_INVITES_ENABLED: 'true',
    })) vi.stubEnv(key, value);
    read = listed('18078920227752107');
    write = { body: { success: true } };
    calls = [];
    logged.mockClear();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url: String(url), token: new Headers(init.headers).get('authorization') });
      const next = method === 'POST' ? write : read;
      if (next instanceof Error) throw next;
      return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status ?? 200 });
    });
    await q("UPDATE instagram_accounts SET status='active', connection_kind='unified', access_token_enc=$2 WHERE id=ANY($1::uuid[])", [[igA, igB], encrypt(TOKEN)]);
    await q("DELETE FROM audit_logs WHERE account_id=$1 AND action LIKE 'instagram.collab_invite.%'", [a.accountId]);
    await q('DELETE FROM auth_rate_limits WHERE key=ANY($1)', [
      [igA, igB].flatMap((id) => ['Read', 'Answer'].map((what) => rateLimitStorageKey(`instagramCollab${what}:${a.accountId}:${id}`, HOUR)))]);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('answers 404 not_available while a switch is off, and the status does not offer the card', async () => {
    const offered = async () => (await answer(await callRoute(status, await signedRequest(viewer, 'GET', '/api/instagram/status')))).body.collabInvitesEnabled;
    expect(await offered()).toBe(true);
    for (const [key, value] of [['INSTAGRAM_COLLAB_INVITES_ENABLED', ''], ['INSTAGRAM_COLLAB_INVITES_ENABLED', 'TRUE'], ['INSTAGRAM_ENABLED', '']]) {
      vi.stubEnv(key, value);
      expect(await get()).toEqual(code(404, 'not_available'));
      expect(await post(YES)).toEqual(code(404, 'not_available'));
      expect(await offered()).toBeUndefined();
      vi.stubEnv(key, 'true');
    }
    expect(calls).toEqual([]);
  });

  it('owners and admins read the invites, with one call to Meta', async () => {
    for (const user of [owner, admin]) expect(await get(user)).toEqual({ status: 200, body: { invites: [shown('18078920227752107')], more: false } });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ method: 'GET', url: `https://graph.facebook.com/v27.0/71${seed}/collaboration_invites?limit=25`, token: `Bearer ${TOKEN}` });
    expect(await audits()).toEqual([]);
  });

  it('an admin answers: asked once, audited without the post', async () => {
    expect(await post(YES, admin)).toEqual({ status: 200, body: { result: 'accepted' } });
    expect(await post({ ...YES, accept: false })).toEqual({ status: 200, body: { result: 'declined' } });
    expect(calls.map((c) => [c.method, new URL(c.url).search])).toEqual([
      ['POST', '?media_id=18078920227752107&accept=true'], ['POST', '?media_id=18078920227752107&accept=false']]);
    expect(await audits()).toEqual([
      { by: admin.userId, action: 'instagram.collab_invite.accept', resource_id: igA, metadata: {} },
      { by: owner.userId, action: 'instagram.collab_invite.decline', resource_id: igA, metadata: {} },
    ]);
  });

  it('refuses agents, viewers, no session and a request without CSRF or from another site', async () => {
    for (const user of [agent, viewer]) {
      expect(await get(user)).toEqual(code(403, 'forbidden'));
      expect(await post(YES, user)).toEqual(code(403, 'forbidden'));
    }
    const bare = new Request(`http://localhost${path(igA)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(YES) });
    expect((await callRoute(POST, bare, { id: igA })).status).toBe(401);
    for (const change of [(h: Headers) => h.delete('x-csrf-token'), (h: Headers) => h.set('origin', 'https://evil.example')]) {
      const signed = await signedRequest(owner, 'POST', path(igA), YES);
      const headers = new Headers(signed.headers);
      change(headers);
      expect((await callRoute(POST, new Request(signed.url, { method: 'POST', headers, body: JSON.stringify(YES) }), { id: igA })).status).toBe(403);
    }
    expect(calls).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it("another workspace's account, an unknown and a wrong id are not found", async () => {
    for (const id of [igB, '00000000-0000-4000-8000-000000000000', 'x']) {
      expect(await get(owner, id), id).toEqual(code(404, 'not_found'));
      expect(await post(YES, owner, id), id).toEqual(code(404, 'not_found'));
    }
    expect(calls).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it.each([
    ["connection_kind='instagram_login'", 'other_login'], ["connection_kind='facebook_page', facebook_page_id='123'", 'other_login'],
    ["status='token_invalid'", 'reconnect'], ["access_token_enc='broken'", 'reconnect'], ["status='disconnected', access_token_enc=NULL", 'disconnected'],
  ])('an account with %s: %s, Meta is not asked and nothing is audited', async (set, expected) => {
    await q(`UPDATE instagram_accounts SET ${set} WHERE id=$1`, [igA]);
    expect(await get()).toEqual(code(409, expected));
    expect(await post(YES)).toEqual(code(409, expected));
    await q('UPDATE instagram_accounts SET facebook_page_id=NULL WHERE id=$1', [igA]).catch(() => {});
    expect(calls).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it('refuses a wrong body before Meta is asked', async () => {
    for (const body of [{}, null, { media_id: '1' }, { media_id: 1, accept: true }, { media_id: '1/2', accept: true }, { media_id: '1', accept: 'true' }, { ...YES, all: true }])
      expect(await post(body)).toEqual(code(400, 'invalid_request'));
    expect(calls).toEqual([]);
  });

  it('20 reads and 25 answers an hour for each account, whoever asks', async () => {
    for (let i = 0; i < 20; i += 1) expect((await get(i % 2 ? owner : admin)).status).toBe(200);
    expect((await get(admin)).status).toBe(429);
    for (let i = 0; i < 25; i += 1) expect((await post(YES, i % 2 ? owner : admin)).status).toBe(200);
    expect((await post(YES)).status).toBe(429);
    expect(calls).toHaveLength(45);
    expect(await audits()).toHaveLength(25);
    // The other workspace's account keeps its own count.
    expect((await get(pair.b.users.owner, igB)).status).toBe(200);
  });

  it.each([[190, 'reconnect'], [10, 'no_permission'], [200, 'no_permission'], [4, 'busy'], [100, 'refused'], [999999, 'refused']])(
    'Meta refuses an answer with %s: %s, asked once, nothing read again', async (metaCode, expected) => {
      write = refused(metaCode);
      expect(await post(YES)).toEqual(code(422, expected));
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(new RegExp(`${RAW}|${TOKEN}|${CAPTION}|rose|18078920227752107`));
    });

  describe('no clear answer', () => {
    it.each<[string, Answer]>([
      ['a timeout', new DOMException('late', 'TimeoutError') as unknown as Error], ['a lost connection', new TypeError('fetch failed')],
      ['a 500', { status: 500, body: {} }], ['a temporary fault', refused(2, 503)], ['a page that is no JSON', { body: '<html>' }], ['no success', { body: { success: false } }],
    ])('%s: reads the list again, never answers again', async (_name, what) => {
      write = what;
      read = listed('5');
      expect(await post(YES)).toEqual({ status: 200, body: { result: 'gone' } });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);

      read = listed('5', '18078920227752107');
      expect(await post(YES)).toEqual({ status: 502, body: { error: 'unclear', code: 'unclear', invites: [shown('5'), shown('18078920227752107')], more: false } });
      // A list that is cut off, broken or missing proves nothing.
      for (const [next, extra] of [
        [{ body: { data: [row('5')], paging: { next: 'https://graph.facebook.com/x' } } }, { invites: [shown('5')], more: true }],
        [{ body: {} }, {}], [new TypeError('fetch failed'), {}],
      ] as [Answer, object][]) {
        read = next;
        expect(await post(YES)).toEqual({ status: 502, body: { error: 'unclear', code: 'unclear', ...extra } });
      }
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(5);
      expect(await audits()).toHaveLength(5);
    });
  });

  it('a read that fails has its own codes', async () => {
    for (const [what, status, expected] of [
      [refused(190), 422, 'reconnect'], [refused(10), 422, 'no_permission'], [refused(4), 422, 'busy'], [refused(100), 502, 'read_failed'],
      [{ status: 500, body: {} }, 502, 'read_failed'], [new TypeError('fetch failed'), 502, 'read_failed'], [{ body: {} }, 502, 'read_failed'],
    ] as [Answer, number, string][]) {
      read = what;
      expect(await get()).toEqual(code(status, expected));
    }
  });
});
