// A07 (172) on PostgreSQL, through the real route: many contacts into one sequence. Who is left out and why, nobody twice, and no flow or
// webhook starts.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true, limit: 1, remaining: 1, reset: 0 }) }));

import { POST } from '@/app/api/contacts/bulk/route';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { AREAS } from '@/lib/auth/route-areas';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, values))[0].id;
const NONE = { archived: 0, blocked: 0, opted_out: 0, joined_before: 0, no_address: 0, no_access: 0 };

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01] many contacts into a sequence (A07)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, instagram = '', n = 0;
  const person = async (set: Record<string, unknown> = {}, t = a) => {
    const row: Record<string, unknown> = { account_id: t.accountId, user_id: t.users.owner.userId, name: 'secret-words', phone: `+9196${String(Date.now()).slice(-4)}${1000 + ++n}`, ...set };
    const names = Object.keys(row);
    return insert(`INSERT INTO contacts(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  };
  const sequence = async (channel = 'whatsapp', status = 'active', t = a) => {
    const id = await insert('INSERT INTO sequences(account_id,channel,name,status) VALUES($1,$2,$3,$4)', [t.accountId, channel, `S ${randomUUID().slice(0, 8)}`, status]);
    await q("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit) VALUES($1,$2,0,2,'hours'),($1,$2,1,1,'days')", [t.accountId, id]);
    return id;
  };
  const chat = (contact: string) => q("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)", [a.accountId, a.users.owner.userId, contact, instagram]);
  const add = async (sequenceId: string, contactIds: string[], more: Record<string, unknown> = {}, user: FixtureUser = a.users.agent, expected = contactIds.length) => {
    const response = await callRoute(POST, await signedRequest(user, 'POST', '/api/contacts/bulk', { scope: { contactIds }, action: { type: 'add_to_sequence', sequenceId, ...more }, expected }));
    return { status: response.status, body: await response.json() };
  };
  const inside = async (id: string) => q<{ contact_id: string; status: string; next_position: number; hours: number }>(`SELECT contact_id::text, status, next_position,
    round(extract(epoch FROM next_due_at-subscribed_at)/3600)::int AS hours FROM sequence_subscriptions WHERE sequence_id=$1`, [id]);

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'bulkseq' }));
    instagram = await insert('INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,$3,$4,$5)', [a.accountId, `82${String(Date.now()).slice(-8)}`, 'shop', 'not-used', a.users.owner.userId]);
  }, 120_000);
  beforeEach(() => {
    for (const [name, value] of Object.entries({ CONTACT_BULK_SEQUENCE_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify' })) vi.stubEnv(name, value);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('adds who can get it and says why the others are left out; a preview gives the same numbers and saves nothing', async () => {
    const id = await sequence();
    const good = await person(), byName = await person({ phone: '', wa_user_id: `u${randomUUID().slice(0, 8)}` }), igOut = await person({ instagram_opted_out_at: new Date() });
    const before = [];
    for (const status of ['active', 'unsubscribed', 'completed']) {
      before.push(await person());
      await q('INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id,status,next_position,ended_at) VALUES($1,$2,$3,$4,1,$5)', [a.accountId, id, before.at(-1), status, status === 'active' ? null : new Date()]);
    }
    const others = [await person({ opted_out_at: new Date() }), await person({ blocked_at: new Date(), opted_out_at: new Date() }), await person({ archived_at: new Date() }), await person({ phone: '' }), ...before];
    const everyone = [good, byName, igOut, ...others];
    const answer = { matched: 10, changed: 3, left_out: { archived: 1, blocked: 1, opted_out: 1, joined_before: 3, no_address: 1, no_access: 0 } };
    const started = async () => (await q('SELECT (SELECT count(*) FROM jobs WHERE tenant_id=$1)::int AS jobs, (SELECT count(*) FROM flow_runs WHERE account_id=$1)::int AS runs', [a.accountId]))[0];
    const nothing = await started();
    expect(await add(id, everyone, { preview: true })).toEqual({ status: 200, body: answer });
    expect(await inside(id)).toHaveLength(3);
    expect(await add(id, everyone)).toEqual({ status: 200, body: answer });
    const rows = await inside(id);
    expect(rows).toHaveLength(6);
    for (const contact of [good, byName, igOut]) expect(rows.find((row) => row.contact_id === contact)).toEqual({ contact_id: contact, status: 'active', next_position: 0, hours: 2 });
    // Nobody who was in it before starts again.
    expect(before.map((contact) => rows.find((row) => row.contact_id === contact)!.status)).toEqual(['active', 'unsubscribed', 'completed']);
    expect(await started()).toEqual(nothing);
    expect(await q("SELECT user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND action='contacts.added_to_sequence' AND resource_id=$2", [a.accountId, id]))
      .toEqual([{ user_id: a.users.agent.userId, metadata: { contacts: 3, left_out: 7 } }]);
  });

  it('on Instagram needs an Instagram chat and no Instagram opt-out, and Instagram switched on', async () => {
    const id = await sequence('instagram');
    const good = await person({ phone: '' }), out = await person({ instagram_opted_out_at: new Date() }), noChat = await person();
    await chat(good);
    await chat(out);
    expect((await add(id, [good, out, noChat])).body).toEqual({ matched: 3, changed: 1, left_out: { ...NONE, opted_out: 1, no_address: 1 } });
    vi.stubEnv('INSTAGRAM_ENABLED', '');
    expect((await add(id, [good])).status).toBe(404);
  });

  it('a double click adds everybody once', async () => {
    const id = await sequence();
    const people = [await person(), await person(), await person()];
    const answers = await Promise.all([add(id, people), add(id, people)]);
    expect(answers.map((entry) => entry.status)).toEqual([200, 200]);
    expect(answers.map((entry) => entry.body.changed).sort()).toEqual([0, 3]);
    expect(await inside(id)).toHaveLength(3);
  });

  it("refuses an archived or another workspace's sequence, other people's contacts, viewers, a changed count and the switched-off tool", async () => {
    const id = await sequence(), mine = await person(), theirs = await person({}, b);
    for (const other of [await sequence('whatsapp', 'archived'), await sequence('whatsapp', 'active', b), randomUUID()])
      for (const more of [{}, { preview: true }]) expect((await add(other, [mine], more)).status).toBe(404);
    expect(await add(id, [mine, theirs])).toMatchObject({ status: 409, body: { matched: 1 } });
    expect((await add(id, [mine], {}, a.users.viewer)).status).toBe(403);
    expect((await add(id, [mine], { preview: false })).status).toBe(400);
    vi.stubEnv('CONTACT_BULK_SEQUENCE_ENABLED', '');
    expect((await add(id, [mine])).status).toBe(400);
    expect(await inside(id)).toEqual([]);
  });

  it('a member whose own role has no Automations cannot use it', async () => {
    const id = await sequence(), mine = await person();
    const access = { ...Object.fromEntries(AREAS.map((area) => [area, 'agent'])), automation: 'viewer' } as CustomRole['access'];
    const role = await insert("INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,$2,'agent',$3)", [a.accountId, `R ${n}`, JSON.stringify(access)]);
    await q('UPDATE account_memberships SET role=$4,custom_role_id=$3 WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId, role, standingRole({ baseRole: 'agent', access })]);
    clearSessionCacheForTests();
    try {
      vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
      expect((await add(id, [mine])).status).toBe(403);
    } finally {
      await q("UPDATE account_memberships SET role='agent',custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [a.accountId, a.users.agent.userId]);
      clearSessionCacheForTests();
    }
    expect(await inside(id)).toEqual([]);
  });

  it('takes 5,000 people and refuses 5,001', async () => {
    const id = await sequence(), tag = await insert('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', [a.accountId, a.users.owner.userId, `Many ${n}`]);
    await q(`WITH made AS (INSERT INTO contacts(account_id,user_id,phone) SELECT $1,$2,'+9195'||(10000000+i) FROM generate_series(1,5001) i RETURNING id)
      INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1,id,$3 FROM made`, [a.accountId, a.users.owner.userId, tag]);
    const all = async (expected: number) => {
      const response = await callRoute(POST, await signedRequest(a.users.agent, 'POST', '/api/contacts/bulk', { scope: { tagIds: [tag] }, action: { type: 'add_to_sequence', sequenceId: id }, expected }));
      return { status: response.status, body: await response.json() };
    };
    const refused = await all(5001);
    expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining('5,000')]);
    expect(await inside(id)).toEqual([]);
    await q('DELETE FROM contact_tags WHERE ctid IN (SELECT ctid FROM contact_tags WHERE tag_id=$1 LIMIT 1)', [tag]);
    expect((await all(5000)).body).toEqual({ matched: 5000, changed: 5000, left_out: NONE });
  });
});
