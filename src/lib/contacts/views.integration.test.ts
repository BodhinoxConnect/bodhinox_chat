// A07 (176) on PostgreSQL: a saved view of the contact table belongs to one member of one workspace, holds only what the table knows
// and never the search text, and stays readable when its tag, list or segment is gone. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { createContactView, deleteContactView, listContactViews, reorderContactViews, updateContactView } from './views';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
type Who = TenantContext & { userId: string };
const as = (userId: string, role: NonNullable<TenantContext['role']>, accountId: string = A): Who => ({ accountId, userId, role });
const boss = as(ownerA, 'owner'), agent = as(agentA, 'agent'), viewer = as(viewerA, 'viewer'), bossB = as(ownerB, 'owner', B);
/** The viewer is a member of workspace B too: the same person, another workspace. */
const viewerInB = as(viewerA, 'viewer', B);
let owner: pg.Client;

const rows = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
const run = <T>(who: Who, work: (tx: TenantTransaction) => Promise<T>) => withTenant(who, work);
const list = (who: Who) => run(who, (tx) => listContactViews(tx, who.accountId, who.userId));
const patch = (who: Who, id: string, body: unknown) => run(who, (tx) => updateContactView(tx, who.accountId, who.userId, id, body));
const order = (who: Who, ids: unknown) => run(who, (tx) => reorderContactViews(tx, who.accountId, who.userId, { ids }));
const remove = (who: Who, id: string) => run(who, (tx) => deleteContactView(tx, who.accountId, who.userId, id));
const VIEW = { filters: {}, sort: { key: 'created', dir: 'desc' }, columns: ['tags'], layout: 'table' };
const post = (who: Who, body: unknown) => run(who, (tx) => createContactView(tx, who.accountId, who.userId, body));
const save = (who: Who, name: string, filters: object = {}) => post(who, { name, view: { ...VIEW, filters } });
const tag = (account: string, user: string) => one('INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,$4)', [account, user, `t ${randomUUID()}`, '#112233']);
const contactList = (account: string, user: string) => one('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3)', [account, user, `l ${randomUUID()}`]);
const segment = (account: string, user: string) => one("INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,'{\"conditions\":[{\"field\":\"blocked\",\"op\":\"is\",\"value\":false}]}')", [account, user, `s ${randomUUID()}`]);

describe.skipIf(!ownerUrl || !appUrl)('saved contact views on PostgreSQL (A07)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'View test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, agentA, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Views A',$2),($3,'Views B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'owner'),($5,$4,'viewer')",
      [A, ownerA, agentA, viewerA, B, ownerB]);
  });
  beforeEach(async () => { await owner.query('DELETE FROM contact_views WHERE account_id=ANY($1::uuid[])', [[A, B]]); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('nobody else reads, changes, moves or deletes a view: a colleague, the owner, another workspace, or the same person in another workspace', async () => {
    const mine = await save(viewer, 'Mine', { consent: 'opted_in' });
    for (const who of [boss, agent, bossB, viewerInB]) {
      const own = await save(who, 'Own');
      expect((await list(who)).map((v) => v.id)).toEqual([own.id]);
      await expect(patch(who, mine.id, { name: 'x' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(order(who, [mine.id, own.id])).rejects.toMatchObject({ code: 'not_found' });
      await expect(remove(who, mine.id)).rejects.toMatchObject({ code: 'not_found' });
      // The row policy says so too, without the code's filters, and refuses a row for somebody else.
      expect(await run(who, (tx) => tx.$queryRaw`SELECT id FROM contact_views WHERE id=${mine.id}::uuid`)).toEqual([]);
      expect(await run(who, (tx) => tx.$executeRaw`UPDATE contact_views SET name='x' WHERE id=${mine.id}::uuid`)).toBe(0);
      expect(await run(who, (tx) => tx.$executeRaw`DELETE FROM contact_views WHERE id=${mine.id}::uuid`)).toBe(0);
      await expect(run(who, (tx) => tx.$executeRaw`INSERT INTO contact_views(account_id,user_id,name,view) VALUES(${A}::uuid,${viewerA}::uuid,'x','{}'::jsonb)`)).rejects.toThrow(/row-level security/);
    }
    expect(await list(viewer)).toEqual([mine]);
  });

  it('a viewer keeps, renames, replaces, orders and deletes their own', async () => {
    const [a, b, c] = [await save(viewer, ' First '), await save(viewer, 'Second'), await save(viewer, 'Third')];
    expect(a).toMatchObject({ name: 'First', view: VIEW, removed: [] });
    expect(await patch(viewer, a.id, { name: 'Renamed' })).toEqual({ ...a, name: 'Renamed' });
    const next = { filters: { channel: 'instagram', subscribedOnly: true, ownerId: 'none', lead: 'hot', consent: 'opted_out' }, sort: { key: 'seen', dir: 'asc' }, columns: ['created', 'tags'], layout: 'list' };
    expect(await patch(viewer, a.id, { view: next })).toEqual({ ...a, name: 'Renamed', view: { ...next, columns: ['tags', 'created'] } });
    expect((await order(viewer, [c.id, a.id, b.id])).map((v) => v.id)).toEqual([c.id, a.id, b.id]);
    // One that is not named goes last.
    expect((await order(viewer, [b.id])).map((v) => v.id)).toEqual([b.id, c.id, a.id]);
    await expect(order(viewer, [a.id, randomUUID()])).rejects.toMatchObject({ code: 'not_found' });
    for (const ids of [[], [a.id, a.id.toUpperCase()], ['nope'], undefined]) await expect(order(viewer, ids)).rejects.toMatchObject({ code: 'invalid_view' });
    await remove(viewer, c.id);
    await expect(remove(viewer, c.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await list(viewer)).map((v) => v.id)).toEqual([b.id, a.id]);
  });

  it('stops at 20 for each member, also when two windows save at once', async () => {
    for (let i = 0; i < 19; i++) await save(viewer, `V${i}`);
    const both = await Promise.allSettled([save(viewer, 'one'), save(viewer, 'two')]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(save(viewer, 'one more')).rejects.toMatchObject({ code: 'limit' });
    expect(await list(viewer)).toHaveLength(20);
    await save(agent, 'A colleague still can');
  });

  it('refuses search text and everything it does not know, and stores nothing of it', async () => {
    const id = randomUUID();
    const wrong: unknown[] = [
      ...[{ search: 'Asha' }, { q: 'Asha' }, { contactIds: [id] }, { ownerId: 'Asha' }, { ownerId: '919876543210' }, { tagIds: ['Asha'] }, { tagIds: [] }, { segmentId: 'Asha' }, { channel: 'Asha' },
        { consent: 'Asha' }, { lead: 'Asha' }, { subscribedOnly: 'Asha' }, { name: { contains: 'Asha' } }, { segmentId: id, listId: id }, { tagIds: Array.from({ length: 51 }, () => randomUUID()) }]
        .map((filters) => ({ ...VIEW, filters })),
      { ...VIEW, search: 'Asha' }, { ...VIEW, sort: { key: 'Asha', dir: 'asc' } }, { ...VIEW, sort: { key: 'name', dir: 'asc', by: 'Asha' } }, { ...VIEW, columns: ['Asha'] }, { ...VIEW, columns: 'tags' },
      { ...VIEW, layout: 'Asha' }, { filters: {} }, [], null, 'Asha',
    ];
    const mine = await save(viewer, 'Mine');
    for (const view of wrong) {
      await expect(post(viewer, { name: 'x', view }), JSON.stringify(view)).rejects.toMatchObject({ code: 'invalid_view' });
      await expect(patch(viewer, mine.id, { view }), JSON.stringify(view)).rejects.toMatchObject({ code: 'invalid_view' });
    }
    await expect(post(viewer, { name: 'x', view: VIEW, user_id: agentA })).rejects.toMatchObject({ code: 'invalid_view' });
    for (const body of [{}, { position: 3 }, null]) await expect(patch(viewer, mine.id, body)).rejects.toMatchObject({ code: 'invalid_view' });
    for (const name of [undefined, '', '  ', '\u0000', 7]) await expect(post(viewer, { name, view: VIEW })).rejects.toMatchObject({ code: 'name_required' });
    await expect(post(viewer, { name: 'x'.repeat(61), view: VIEW })).rejects.toMatchObject({ code: 'name_too_long' });
    expect(await rows('SELECT name, view FROM contact_views WHERE account_id=$1', [A])).toEqual([{ name: 'Mine', view: VIEW }]);
    // The table refuses a view over 4 KB by itself; the largest one the code takes fits.
    await expect(owner.query('INSERT INTO contact_views(account_id,user_id,name,view) VALUES($1,$2,$3,$4)', [A, viewerA, 'x', JSON.stringify({ x: 'y'.repeat(4096) })])).rejects.toThrow(/check constraint/);
    await save(viewer, 'x'.repeat(60), { tagIds: Array.from({ length: 50 }, () => randomUUID()), channel: 'instagram', subscribedOnly: true, ownerId: id, consent: 'opted_out', lead: 'warm' });
  });

  it('a deleted tag, list or segment is left out with a note, and one of another workspace reads the same', async () => {
    const [kept, gone, foreign, l, s] = [await tag(A, ownerA), await tag(A, ownerA), await tag(B, ownerB), await contactList(A, ownerA), await segment(A, ownerA)];
    const byTags = await save(viewer, 'tags', { tagIds: [kept.toUpperCase(), gone], consent: 'opted_in' });
    const byList = await save(viewer, 'list', { listId: l }), bySegment = await save(viewer, 'segment', { segmentId: s });
    for (const view of [byTags, byList, bySegment]) expect(view.removed).toEqual([]);
    await owner.query('DELETE FROM tags WHERE id=$1', [gone]);
    await owner.query('DELETE FROM contact_lists WHERE id=$1', [l]);
    await owner.query('DELETE FROM segments WHERE id=$1', [s]);
    expect((await list(viewer)).map((v) => [v.view.filters, v.removed])).toEqual([
      [{ tagIds: [kept.toUpperCase()], consent: 'opted_in' }, ['tags']], [{}, ['list']], [{}, ['segment']]]);
    expect((await patch(viewer, byList.id, { name: 'renamed' })).removed).toEqual(['list']);
    for (const filters of [{ tagIds: [foreign] }, { listId: await contactList(B, ownerB) }, { segmentId: await segment(B, ownerB) }])
      expect((await save(viewer, 'foreign', filters)).view.filters).toEqual({});
  });

  it('a stored view with parts nobody knows any more still reads', async () => {
    await owner.query('INSERT INTO contact_views(account_id,user_id,name,view,position) VALUES($1,$2,$3,$4,0),($1,$2,$5,$6,1)', [A, viewerA, 'old', JSON.stringify({
      filters: { consent: 'maybe', channel: 'whatsapp', search: 'Asha' }, sort: { key: 'gone', dir: 'asc' }, columns: ['gone', 'email'], layout: 'cards' }), 'empty', '{}']);
    const usual = { sort: { key: 'created', dir: 'desc' }, layout: 'table' };
    expect((await list(viewer)).map((v) => v.view)).toEqual([
      { ...usual, filters: { channel: 'whatsapp' }, columns: ['email'] }, { ...usual, filters: {}, columns: ['channels', 'tags', 'owner', 'city', 'lastSeen'] }]);
  });

  it('goes with its workspace', async () => {
    const account = randomUUID();
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Views C',$2)", [account, ownerA]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, ownerA]);
    const view = await save(as(ownerA, 'owner', account), 'Mine');
    await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
    expect(await rows('SELECT 1 FROM contact_views WHERE id=$1', [view.id])).toEqual([]);
  });
});
