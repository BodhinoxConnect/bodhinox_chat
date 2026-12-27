// A07 (150) on PostgreSQL: up to 100 tags change or go in one request, each in its own step, without a flow, a rule or a webhook, and
// never another workspace's tag. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { bulkTags, deleteTag, listManagedTags, tagUsage, updateTag, type TagBulkResult } from './tag-manage';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
type Who = TenantContext & { userId: string };
const as = (userId: string, role: NonNullable<TenantContext['role']>, accountId: string = A): Who => ({ accountId, userId, role });
const boss = as(ownerA, 'owner'), admin = as(agentA, 'admin'), agent = as(agentA, 'agent'), viewer = as(agentA, 'viewer');
let owner: pg.Client;

const rows = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
const tag = (name = `t ${randomUUID()}`, account = A) => one("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,'#112233')", [account, account === A ? agentA : ownerB, name]);
const tags = (count: number, account = A) => Promise.all(Array.from({ length: count }, () => tag(undefined, account)));
const contact = (account = A) => one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Tag test')", [account, account === A ? ownerA : ownerB, `+9199${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`]);
const put = (contactId: string, tagId: string, account = A) => owner.query('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [account, contactId, tagId]);
const stored = async (id: string) => (await rows('SELECT name, color, category, emoji, description FROM tags WHERE id=$1', [id]))[0];
const list = (who: Who) => withTenant(who, (tx) => listManagedTags(tx, who.accountId));
const usage = (who: Who, ids: string[]) => withTenant(who, (tx) => tagUsage(tx, who.accountId, ids));
const remove = (ids: string[], who: Who = boss) => bulkTags(who, { ids, action: { type: 'delete' } });
const audits = (action: string) => rows('SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at, id', [A, action]);
const jobs = async () => (await rows('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]))[0].n;

describe.skipIf(!ownerUrl || !appUrl)('managing tags on PostgreSQL (A07)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Tag test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tags A',$2),($3,'Tags B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
  });
  beforeEach(async () => {
    await owner.query('DELETE FROM tags WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM audit_logs WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists every tag of the workspace with its contacts, whoever made it, to every member', async () => {
    const [mine, theirs] = [await tag('b used'), await tag('A foreign', B)];
    await tag('a unused');
    await owner.query("INSERT INTO tags(account_id,user_id,name,archived_at) VALUES($1,$2,'C old',now())", [A, ownerA]);
    for (const c of [await contact(), await contact()]) await put(c, mine);
    await put(await contact(B), theirs, B);
    for (const who of [boss, viewer]) expect((await list(who)).map((t) => [t.name, t.contacts, t.archived_at !== null])).toEqual([['a unused', 0, false], ['b used', 2, false], ['C old', 0, true]]);
  });

  it('changes name, colour, category, emoji and description, clears the last three, and records ids only', async () => {
    const id = await tag('Old');
    const changed = await updateTag(admin, id, { name: '  New\nname ', color: '#AABBCC', category: ' Sales ', emoji: '👩🏻‍❤️‍💋‍👩🏼', description: ' What it is for ' });
    expect(changed).toMatchObject({ id, name: 'New name', color: '#AABBCC', category: 'Sales', emoji: '👩🏻‍❤️‍💋‍👩🏼', description: 'What it is for', contacts: 0 });
    expect(await updateTag(admin, id, { emoji: '🇮🇳' })).toMatchObject({ name: 'New name', emoji: '🇮🇳', description: 'What it is for' });
    expect(await updateTag(admin, id, { category: null, emoji: '', description: ' ' })).toMatchObject({ category: null, emoji: null, description: null, color: '#AABBCC' });
    const log = await audits('tags.updated');
    expect(log).toHaveLength(3);
    expect(log[0]).toEqual({ user_id: agentA, resource_id: id, metadata: { name: true, color: true, category: true, emoji: true, description: true } });
  });

  it.each([{}, [], null, { name: 5 }, { color: 'red' }, { color: '#12345' }, { color: null }, { emoji: 'vip' }, { emoji: '😀😀' }, { emoji: '1' }, { category: 'x'.repeat(41) },
    { description: 'x'.repeat(201) }, { account_id: B }, { name: 'x', archived_at: null }, { user_id: ownerB, name: 'x' }])('refuses %j', async (body) => {
    const id = await tag('Kept');
    await expect(updateTag(boss, id, body)).rejects.toMatchObject({ code: 'invalid_tag', status: 400 });
    expect((await stored(id)).name).toBe('Kept');
  });

  it('refuses an empty, a long and a used name; capitals and spaces do not count, another workspace does not either', async () => {
    const id = await tag('One');
    await tag(' İstanbul VIP ');
    await tag('Theirs', B);
    await expect(updateTag(boss, id, { name: ' \n ' })).rejects.toMatchObject({ code: 'name_required' });
    await expect(updateTag(boss, id, { name: 'x'.repeat(101) })).rejects.toMatchObject({ code: 'name_too_long' });
    for (const name of [' İstanbul VIP ', 'İstanbul vip', 'İSTANBUL VIP']) await expect(updateTag(boss, id, { name, color: '#000000' })).rejects.toMatchObject({ code: 'name_taken', status: 409 });
    expect(await stored(id)).toMatchObject({ name: 'One', color: '#112233' });
    expect((await updateTag(boss, id, { name: 'ONE' })).name).toBe('ONE');
    expect((await updateTag(boss, id, { name: 'theirs' })).name).toBe('theirs');
  });

  it('two tags that already share a name can still change their colour', async () => {
    const [first] = [await tag('Twin'), await tag('Twin')];
    expect(await updateTag(boss, first, { name: 'Twin', color: '#000000' })).toMatchObject({ color: '#000000' });
  });

  it('of requests at the same moment for one name, exactly one gets it', async () => {
    const ids = await tags(6);
    const results = await Promise.allSettled(ids.map((id, i) => updateTag(boss, id, { name: i % 2 ? 'SAME' : 'same' })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'name_taken' });
    expect(await rows("SELECT id FROM tags WHERE account_id=$1 AND lower(name)='same'", [A])).toHaveLength(1);
  });

  it('an agent changes nothing, also not in raw SQL', async () => {
    const id = await tag('Safe');
    for (const who of [agent, viewer]) {
      await expect(updateTag(who, id, { name: 'x' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(deleteTag(who, id)).rejects.toMatchObject({ code: 'not_found' });
      expect(await remove([id], who)).toMatchObject({ done: 0, failed: [{ id }] });
      expect(await withTenant(who, (tx) => tx.$executeRaw`UPDATE tags SET emoji='x' WHERE id=${id}::uuid`)).toBe(0);
    }
    expect(await stored(id)).toMatchObject({ name: 'Safe', emoji: null });
  });

  it("another workspace's tag is not found, alone or hidden among 99 own ones, and nothing changes", async () => {
    const [own, foreign] = [await tags(99), await tag('Foreign', B)];
    const c = await contact(B);
    await put(c, foreign, B);
    await expect(updateTag(boss, foreign, { name: 'x' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(deleteTag(boss, foreign)).rejects.toMatchObject({ code: 'not_found' });
    for (const ids of [[foreign], [...own.slice(0, 50), foreign, ...own.slice(50)], [...own, randomUUID()]]) {
      await expect(usage(boss, ids)).rejects.toMatchObject({ code: 'not_found' });
      for (const action of [{ type: 'delete' }, { type: 'update', color: '#000000' }]) await expect(bulkTags(boss, { ids, action })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    }
    expect(await rows('SELECT DISTINCT color FROM tags WHERE account_id=ANY($1::uuid[])', [[A, B]])).toEqual([{ color: '#112233' }]);
    expect(await rows('SELECT account_id, count(*)::int AS n FROM tags WHERE account_id=ANY($1::uuid[]) GROUP BY 1 ORDER BY 2', [[A, B]])).toEqual([{ account_id: B, n: 1 }, { account_id: A, n: 99 }]);
    expect(await rows('SELECT 1 FROM contact_tags WHERE tag_id=$1', [foreign])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM audit_logs WHERE account_id=ANY($1::uuid[])', [[A, B]])).toEqual([]);
  });

  it('changes colour and category of 100 tags; 101, none, a name and unknown keys are refused', async () => {
    const ids = await tags(101);
    const hundred = ids.slice(0, 100);
    for (const action of [{ type: 'delete' }, { type: 'update', color: '#000000' }]) await expect(bulkTags(boss, { ids, action })).rejects.toMatchObject({ code: 'too_many', status: 400 });
    for (const body of [null, {}, { ids: hundred }, { ids: [], action: { type: 'delete' } }, { ids: ['x'], action: { type: 'delete' } }, { ids: hundred, action: { type: 'update' } },
      { ids: hundred, action: { type: 'update', name: 'x' } }, { ids: hundred, action: { type: 'update', emoji: '😀' } }, { ids: hundred, action: { type: 'delete', color: '#000000' } }, { ids: hundred, action: { type: 'merge' } }])
      await expect(bulkTags(boss, body)).rejects.toMatchObject({ code: 'invalid_tag' });
    // The same tag twice, once in capitals, counts once.
    expect(await bulkTags(boss, { ids: [...hundred, ids[0].toUpperCase()], action: { type: 'update', color: '#00FF00', category: 'Sales' } })).toEqual({ done: 100, failed: [] });
    expect(await rows('SELECT color, category, count(*)::int AS n FROM tags WHERE account_id=$1 GROUP BY 1,2 ORDER BY 3', [A])).toEqual([{ color: '#112233', category: null, n: 1 }, { color: '#00FF00', category: 'Sales', n: 100 }]);
    await bulkTags(boss, { ids: hundred, action: { type: 'update', category: null } });
    expect(await rows('SELECT 1 FROM tags WHERE account_id=$1 AND category IS NOT NULL', [A])).toEqual([]);
    expect(await audits('tags.updated')).toHaveLength(200);
    expect(await jobs()).toBe(0);
  });

  it('deletes 100 tags in use without a flow, a rule or a webhook, and takes them off the contacts', async () => {
    const ids = await tags(100);
    const kept = await tag();
    const people = [await contact(), await contact()];
    for (const person of people) await owner.query('INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1,$2,x FROM unnest($3::uuid[]) x', [A, person, [...ids, kept]]);
    const endpoint = await one("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://example.invalid/hook','x',ARRAY['contact.tag_added','contact.tag_removed','contact.updated'])", [A, ownerA]);
    const rule = await one("INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,'On removal','tag_removed',$3,true)", [A, ownerA, JSON.stringify({ tag_id: ids[0] })]);
    try {
      expect(await remove(ids)).toEqual({ done: 100, failed: [] });
      expect(await jobs()).toBe(0);
      // The hook does listen: taking a tag off one contact queues it.
      await withTenant(boss, (tx) => tx.$executeRaw`DELETE FROM contact_tags WHERE contact_id=${people[0]}::uuid AND tag_id=${kept}::uuid`);
      expect(await jobs()).toBe(1);
    } finally {
      await owner.query('DELETE FROM webhook_endpoints WHERE id=$1', [endpoint]);
      await owner.query('DELETE FROM automations WHERE id=$1', [rule]);
    }
    expect((await rows('SELECT id FROM tags WHERE account_id=$1', [A])).map((r) => r.id)).toEqual([kept]);
    expect(await rows('SELECT tag_id FROM contact_tags WHERE account_id=$1', [A])).toEqual([{ tag_id: kept }]);
    expect(await rows('SELECT 1 FROM contacts WHERE id=ANY($1::uuid[])', [people])).toHaveLength(2);
    const log = await audits('tags.deleted');
    expect(log.map((r) => r.resource_id).sort()).toEqual([...ids].sort());
    expect(log[0]).toMatchObject({ user_id: ownerA, metadata: { contacts: 2 } });
  });

  it('a fault at the third tag stops only that one, names it, and logs no name', async () => {
    const ids = await tags(5);
    const name = (await stored(ids[2])).name;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await owner.query(`CREATE FUNCTION a07_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fault at %', OLD.name; END $$`);
    let result: TagBulkResult;
    try {
      await owner.query(`CREATE TRIGGER a07_fault BEFORE DELETE ON tags FOR EACH ROW WHEN (OLD.id='${ids[2]}') EXECUTE FUNCTION a07_fault()`);
      result = await remove(ids);
    } finally {
      await owner.query('DROP FUNCTION a07_fault() CASCADE');
    }
    expect(result).toEqual({ done: 4, failed: [{ id: ids[2], name, code: 'failed' }] });
    expect((await rows('SELECT id FROM tags WHERE account_id=$1', [A])).map((r) => r.id)).toEqual([ids[2]]);
    expect((await audits('tags.deleted')).map((r) => r.resource_id)).not.toContain(ids[2]);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).toContain(ids[2]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(name);
  });

  it('two people delete the same tags at once: each tag goes once and the other answer names it', async () => {
    const ids = await tags(20);
    const results = await Promise.allSettled([remove(ids), remove(ids, admin)]);
    const done = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    // The later one may find none of them left before it starts: refused as a whole.
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'not_found' });
    expect(done.reduce((sum, r) => sum + r.done, 0)).toBe(20);
    for (const r of done) for (const f of r.failed) expect(f.code).toBe('not_found');
    expect(await audits('tags.deleted')).toHaveLength(20);
  });

  it('names the segments, flows, rules and sequences that use a tag, also only in the live flow, and leaves archived ones out', async () => {
    const [used, free] = await tags(2);
    const cond = (id: string) => JSON.stringify({ conditions: [{ field: 'tags', op: 'has_any', tagIds: [id] }] });
    const segment = (name: string, id: string, account = A, archived = false) => one('INSERT INTO segments(account_id,user_id,name,filter,archived_at) VALUES($1,$2,$3,$4,$5)', [account, account === A ? ownerA : ownerB, name, cond(id), archived ? new Date() : null]);
    await segment('Seg', used);
    await segment('Seg old', used, A, true);
    // The id is the only thing two workspaces could share; the other one's segment never shows.
    await segment('Seg B', used, B);
    const flow = (name: string, config: object, status = 'draft') => one("INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config) VALUES($1,$2,$3,$4,'keyword',$5)", [A, ownerA, name, status, JSON.stringify(config)]);
    const node = (flowId: string, config: object) => owner.query("INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,'n1','set_tag',$3)", [A, flowId, JSON.stringify(config)]);
    await flow('Trigger flow', { tag_id: used.toUpperCase() });
    await flow('Old flow', { tag_id: used }, 'archived');
    await node(await flow('Step flow', {}), { mode: 'add', tag_id: used });
    const live = await flow('Live flow', {});
    const version = await one("INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,fallback_policy,channel_scope,nodes) VALUES($1,$2,1,'keyword','{}','{}','whatsapp',$3)",
      [A, live, JSON.stringify([{ node_key: 'n1', node_type: 'set_tag', config: { tag_id: used } }])]);
    await owner.query('UPDATE flows SET published_version_id=$2 WHERE id=$1', [live, version]);
    const automation = await one("INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Auto','new_contact')", [A, ownerA]);
    await owner.query("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'add_tag',$3,0)", [A, automation, JSON.stringify({ tag_id: used })]);
    await owner.query("INSERT INTO inbox_rules(account_id,name,conditions,result) VALUES($1,'Inbox',$2,'ignore')", [A, JSON.stringify({ tags_any: [used] })]);
    await owner.query("INSERT INTO routing_rules(account_id,name,conditions,assign_to) VALUES($1,'Route',$2,$3)", [A, JSON.stringify({ tags_any: [used] }), JSON.stringify({ mode: 'member', user_id: ownerA })]);
    await owner.query("INSERT INTO sequences(account_id,channel,name,exit_on_tag_id) VALUES($1,'whatsapp','Seq',$2)", [A, used]);
    await put(await contact(), used);
    const [first, second] = await usage(boss, [used, free]);
    expect(first).toMatchObject({ id: used, contacts: 1, used_by_total: 8 });
    expect(first.used_by.map((use) => `${use.kind} ${use.name}`)).toEqual(['automation Auto', 'flow Live flow', 'flow Step flow', 'flow Trigger flow', 'inbox_rule Inbox', 'routing_rule Route', 'segment Seg', 'sequence Seq']);
    expect(second).toMatchObject({ id: free, contacts: 0, used_by: [], used_by_total: 0 });
    // Not blocked: a tag in use can go, and what used it stays.
    await deleteTag(boss, used);
    expect(await rows("SELECT exit_on_tag_id FROM sequences WHERE account_id=$1 AND name='Seq'", [A])).toEqual([{ exit_on_tag_id: null }]);
    expect(await rows('SELECT 1 FROM segments WHERE account_id=$1', [A])).toHaveLength(2);
    // More than 20 uses: 20 names and the full number.
    for (let i = 0; i < 21; i++) await segment(`Many ${i}`, free);
    const [many] = await usage(boss, [free]);
    expect([many.used_by.length, many.used_by_total]).toEqual([20, 21]);
  });
});
