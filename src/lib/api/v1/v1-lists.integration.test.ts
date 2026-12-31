// v3.2-e: lists and segments through the public API on a real PostgreSQL with the constrained roles.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as contactsRoute } from '@/app/api/v1/contacts/route';
import { GET as listContactsRoute, POST as changeRoute } from '@/app/api/v1/lists/[id]/contacts/route';
import { GET as listsRoute } from '@/app/api/v1/lists/route';
import { GET as segmentContactsRoute } from '@/app/api/v1/segments/[id]/contacts/route';
import { GET as segmentRoute } from '@/app/api/v1/segments/[id]/route';
import { GET as segmentsRoute } from '@/app/api/v1/segments/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases } from '@/lib/db/prisma';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

const databases = fixtureDatabaseUrls();
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, values))[0].id;
let serial = Number(String(Date.now()).slice(-7)) * 10;
const ALL = ['lists:read', 'lists:write', 'contacts:read'];
type Contact = { id: string; name: string; tags: { name: string }[] };

describe.skipIf(!databases)('[TEN-01] lists and segments through the public API (v3.2-e)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  const newKey = async (t: TenantFixture, scopes = ALL) => {
    const key = generateApiKey();
    const id = await insert('INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,$3,$4,$5,$6)',
      [t.accountId, t.users.owner.userId, 'v3.2-e', key.prefix, key.hash, scopes]);
    return { id, key: key.plaintext };
  };
  const contact = (t: TenantFixture, name: string, more: { at?: string; out?: boolean } = {}) => insert(
    'INSERT INTO contacts(account_id,user_id,phone,name,created_at,opted_out_at) VALUES($1,$2,$3,$4,COALESCE($5::timestamptz,now()),CASE WHEN $6 THEN now() END)',
    [t.accountId, t.users.owner.userId, `91982${String(serial++).slice(-8)}`, name, more.at ?? null, more.out ?? false]);
  const list = (t: TenantFixture, name = `List ${randomUUID()}`, state: string | null = null) =>
    insert('INSERT INTO contact_lists(account_id,user_id,name,freeze_state) VALUES($1,$2,$3,$4)', [t.accountId, t.users.owner.userId, name, state]);
  const segment = (t: TenantFixture, conditions: unknown[]) =>
    insert('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4)', [t.accountId, t.users.owner.userId, `Segment ${randomUUID()}`, JSON.stringify({ conditions })]);
  const tag = async (t: TenantFixture, name: string, ...contactIds: string[]) => {
    const id = await insert('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', [t.accountId, t.users.owner.userId, name]);
    for (const contactId of contactIds) await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [t.accountId, contactId, id]);
    return id;
  };
  const hasTag = (id: string) => ({ field: 'tags', op: 'has_any', tagIds: [id] });
  const members = async (id: string) => (await q<{ id: string }>('SELECT contact_id::text AS id FROM contact_list_members WHERE list_id=$1', [id])).map((row) => row.id).sort();
  const contactsState = async (t: TenantFixture) => (await q("SELECT md5(string_agg(to_jsonb(c)::text, ',' ORDER BY id)) AS h FROM contacts c WHERE account_id=$1", [t.accountId]))[0].h;

  const lists = (key: string, query = '') => listsRoute(apiKeyRequest(key, 'GET', `/api/v1/lists${query}`));
  const segments = (key: string, query = '') => segmentsRoute(apiKeyRequest(key, 'GET', `/api/v1/segments${query}`));
  const oneSegment = (key: string, id: string) => segmentRoute(apiKeyRequest(key, 'GET', `/api/v1/segments/${id}`), params(id));
  const inList = (key: string, id: string, query = '') => listContactsRoute(apiKeyRequest(key, 'GET', `/api/v1/lists/${id}/contacts${query}`), params(id));
  const inSegment = (key: string, id: string, query = '') => segmentContactsRoute(apiKeyRequest(key, 'GET', `/api/v1/segments/${id}/contacts${query}`), params(id));
  const change = (key: string, id: string, body: unknown) => changeRoute(apiKeyRequest(key, 'POST', `/api/v1/lists/${id}/contacts`, body), params(id));
  const answer = async (response: Response) => { const body = await response.json(); return `${response.status} ${body.error?.code ?? 'ok'}`; };
  const data = async <T = Contact[]>(response: Response) => { expect(response.status).toBe(200); return (await response.json()).data as T; };
  /** Every page, one after the other. */
  const walk = async (page: (query: string) => Promise<Response>, limit: number, between = async () => {}) => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const body = await (await page(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`)).json();
      expect(body.data.length).toBeLessThanOrEqual(limit);
      seen.push(...body.data.map((row: { id: string }) => row.id));
      cursor = body.meta.next_cursor;
      await between();
    } while (cursor && seen.length < 500);
    return seen;
  };

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'lists' })); }, 60_000);
  beforeEach(() => vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true'));
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('asks for each scope, 401 without a key and 404 while switched off', async () => {
    const who = await contact(a, 'Scope'), listId = await list(a), segmentId = await segment(a, [hasTag(await tag(a, 'scope', who))]);
    const all = async (key: string) => [await lists(key), await inList(key, listId), await change(key, listId, { add: [who] }),
      await segments(key), await oneSegment(key, segmentId), await inSegment(key, segmentId)].map((response) => response.status);
    expect(await all(generateApiKey().plaintext)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(await all((await newKey(a, ['contacts:read', 'contacts:write'])).key)).toEqual([403, 403, 403, 403, 403, 403]);
    // Contacts need contacts:read too.
    expect(await all((await newKey(a, ['lists:read'])).key)).toEqual([200, 403, 403, 200, 200, 403]);
    expect(await all((await newKey(a, ['lists:read', 'contacts:read'])).key)).toEqual([200, 200, 403, 200, 200, 200]);
    expect(await all((await newKey(a, ['lists:write'])).key)).toEqual([403, 403, 200, 403, 403, 403]);
    const { key } = await newKey(a);
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'false');
    expect(await all(key)).toEqual([404, 404, 404, 404, 404, 404]);
  });

  it("gives 404 for another workspace's list and segment, and never lists them", async () => {
    const mine = await contact(a, 'Mine'), theirs = await list(b), theirSegment = await segment(b, [{ field: 'name', op: 'contains', value: 'x' }]);
    const { key } = await newKey(a);
    for (const id of [theirs, randomUUID(), 'x']) {
      expect(await answer(await inList(key, id))).toBe('404 not_found');
      expect(await answer(await change(key, id, { add: [mine] }))).toBe('404 not_found');
    }
    for (const id of [theirSegment, randomUUID(), 'x']) {
      expect(await answer(await oneSegment(key, id))).toBe('404 not_found');
      expect(await answer(await inSegment(key, id))).toBe('404 not_found');
    }
    expect(await members(theirs)).toEqual([]);
    expect((await data(await lists(key))).map((row) => row.id)).not.toContain(theirs);
    expect((await data(await segments(key))).map((row) => row.id)).not.toContain(theirSegment);
  });

  it('adds and removes contacts, names the ids that are not here and changes nothing on a repeat', async () => {
    const one = await contact(a, 'One', { out: true }), two = await contact(a, 'Two'), foreign = await contact(b, 'Foreign'), listId = await list(a);
    const { key } = await newKey(a), before = [await contactsState(a), await contactsState(b)];
    expect(await data(await change(key, listId, { add: [one, two, foreign] }))).toEqual({ added: 2, removed: 0, not_found: [foreign] });
    expect(await members(listId)).toEqual([one, two].sort());
    expect(await data(await change(key, listId, { add: [one, two] }))).toEqual({ added: 0, removed: 0, not_found: [] });
    expect(await data(await change(key, listId, { remove: [one, foreign] }))).toEqual({ added: 0, removed: 1, not_found: [foreign] });
    expect(await members(listId)).toEqual([two]);
    // Consent and everything else on the contacts is as it was.
    expect([await contactsState(a), await contactsState(b)]).toEqual(before);
    for (const body of [{}, { add: [one], remove: [one] }, { add: [one], opted_in: true }, { add: Array.from({ length: 1001 }, () => randomUUID()) }])
      expect(await answer(await change(key, listId, body))).toBe('400 bad_request');
    expect(await answer(await change(key, listId, { add: ['x'.repeat(110_000)] }))).toBe('413 too_large');
    expect(await members(listId)).toEqual([two]);
  });

  it('shows a contact as GET /api/v1/contacts does, and the size and state of a list', async () => {
    const who = await contact(a, 'Shape', { out: true });
    await tag(a, 'shape', who);
    const listId = await list(a, 'Shape list'), { key } = await newKey(a);
    await change(key, listId, { add: [who] });
    const plain = (await data(await contactsRoute(apiKeyRequest(key, 'GET', '/api/v1/contacts?search=Shape')))).find((row) => row.id === who);
    expect(await data(await inList(key, listId))).toEqual([plain]);
    expect(plain!.tags).toHaveLength(1);
    expect((await data<Record<string, unknown>[]>(await lists(key))).find((row) => row.id === listId))
      .toEqual({ id: listId, name: 'Shape list', status: 'ready', contact_count: 1, created_at: expect.any(String), updated_at: expect.any(String) });
  });

  it('refuses a list still being copied and a segment that names it', async () => {
    const who = await contact(a, 'Copy'), { key } = await newKey(a);
    for (const state of ['pending', 'failed']) {
      const listId = await list(a, undefined, state), segmentId = await segment(a, [{ field: 'list', op: 'in_none', listIds: [listId] }]);
      expect(await answer(await inList(key, listId))).toBe('409 list_not_ready');
      expect(await answer(await change(key, listId, { add: [who] }))).toBe('409 list_not_ready');
      expect(await answer(await oneSegment(key, segmentId))).toBe('409 list_not_ready');
      expect(await answer(await inSegment(key, segmentId))).toBe('409 list_not_ready');
      expect((await data<Record<string, unknown>[]>(await lists(key))).find((row) => row.id === listId)?.status).toBe(state === 'pending' ? 'copying' : 'failed');
    }
  });

  it('pages without a loss or a repeat, also for contacts made at the same moment while others arrive', async () => {
    const { key } = await newKey(a), at = '2026-05-05T05:05:05.123456Z', listId = await list(a);
    const same: string[] = [], older: string[] = [];
    for (let i = 0; i < 7; i++) (i < 5 ? same : older).push(await contact(a, `Page ${i}`, { at: i < 5 ? at : '2026-05-05T05:05:05.123400Z' }));
    // Newest first, then the highest id.
    const ids = [...same.sort().reverse(), ...older.sort().reverse()];
    const tagId = await tag(a, 'paged', ...ids), segmentId = await segment(a, [hasTag(tagId)]);
    await change(key, listId, { add: ids });
    const arrive = async () => {
      const late = await contact(a, 'Late');
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, late, tagId]);
      await q('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [a.accountId, listId, late]);
    };
    expect(await walk((query) => inList(key, listId, query), 2, arrive)).toEqual(ids);
    expect((await walk((query) => inSegment(key, segmentId, query), 3)).filter((id) => ids.includes(id))).toEqual(ids);
    // The maximum, and a cursor nobody was given.
    await q(`WITH made AS (INSERT INTO contacts(account_id,user_id,phone,name) SELECT $1,$2,'91983' || lpad(n::text, 8, '0'),'Many' FROM generate_series(1,105) n RETURNING id)
      INSERT INTO contact_list_members(account_id,list_id,contact_id) SELECT $1,$3,id FROM made`, [a.accountId, a.users.owner.userId, listId]);
    expect(await data(await inList(key, listId, '?limit=5000'))).toHaveLength(100);
    expect(await data(await inList(key, listId, `?limit=1&cursor=${Buffer.from(`2020|${randomUUID()}`).toString('base64url')}`))).toHaveLength(1);
    const walked = await walk((query) => lists(key, query), 2);
    expect(new Set(walked).size).toBe(walked.length);
    expect(walked).toContain(listId);
  });

  it('shows a segment with its size, not its filter, and refuses one that names a deleted tag', async () => {
    const yes = await contact(a, 'Yes'), no = await contact(a, 'No', { out: true });
    const tagId = await tag(a, 'sized', yes, no), segmentId = await segment(a, [hasTag(tagId)]), { key } = await newKey(a);
    expect(await data(await oneSegment(key, segmentId))).toEqual({ id: segmentId, name: expect.any(String), created_at: expect.any(String), updated_at: expect.any(String), total: 2, sendable: 1 });
    expect((await data<Record<string, unknown>[]>(await segments(key))).find((row) => row.id === segmentId)).not.toHaveProperty('filter');
    expect((await data(await inSegment(key, segmentId))).map((row) => row.id).sort()).toEqual([yes, no].sort());
    await q('DELETE FROM tags WHERE id=$1', [tagId]);
    expect(await answer(await oneSegment(key, segmentId))).toBe('409 segment_unusable');
    expect(await answer(await inSegment(key, segmentId))).toBe('409 segment_unusable');
  });

  it('stops a read that takes too long with 503, and refuses a third at once', async () => {
    const listId = await list(a), segmentId = await segment(a, [{ field: 'name', op: 'contains', value: 'secret-value' }]), { key } = await newKey(a);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The wait for a lock counts as the statement's time.
    const holder = await fixtureOwnerPool().connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE contacts IN ACCESS EXCLUSIVE MODE');
      const running = [oneSegment(key, segmentId), inSegment(key, segmentId)];
      await vi.waitFor(async () => expect((await q("SELECT 1 FROM pg_locks WHERE NOT granted AND relation='contacts'::regclass")).length).toBe(2), { timeout: 8_000, interval: 50 });
      for (const response of [await lists(key), await inList(key, listId), await oneSegment(key, segmentId), await inSegment(key, segmentId)]) {
        expect(response.headers.get('Retry-After')).toBe('5');
        expect(await answer(response)).toBe('429 too_many_at_once');
      }
      // Another workspace has places of its own: it is not refused, only waits for the same lock (the count reads contacts, A07).
      running.push(lists((await newKey(b)).key));
      expect(await Promise.all(running.map(async (response) => answer(await response)))).toEqual(['503 timeout', '503 timeout', '503 timeout']);
      // The places are free again after the errors. Counting the members has the same limit.
      await holder.query('ROLLBACK');
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE contact_list_members IN ACCESS EXCLUSIVE MODE');
      expect(await Promise.all([lists(key), inList(key, listId)].map(async (response) => answer(await response)))).toEqual(['503 timeout', '503 timeout']);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await lists(key)).status).toBe(200);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-value');
  });

  it('answers 429 over the limit of the key, and over the lower one of segments', async () => {
    const listId = await list(a), segmentId = await segment(a, [{ field: 'name', op: 'contains', value: 'x' }]);
    const { id, key } = await newKey(a);
    for (let i = 0; i < RATE_LIMITS.publicApiSegment.limit; i++) await checkRateLimit(`apikey-segment:${id}`, RATE_LIMITS.publicApiSegment);
    expect(await answer(await oneSegment(key, segmentId))).toBe('429 rate_limited');
    expect(await answer(await inSegment(key, segmentId))).toBe('429 rate_limited');
    expect((await lists(key)).status).toBe(200);
    for (let i = 0; i < RATE_LIMITS.publicApi.limit; i++) await checkRateLimit(`apikey:${id}`, RATE_LIMITS.publicApi);
    for (const response of [await lists(key), await segments(key), await inList(key, listId), await change(key, listId, { add: [randomUUID()] })])
      expect(await answer(response)).toBe('429 rate_limited');
  });
});
