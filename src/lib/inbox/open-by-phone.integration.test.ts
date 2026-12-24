/// <reference types="vite/client" />
// v2.1-k /inbox/open on a real PostgreSQL: the latest visible chat for an exact number, the same answer for unknown and hidden, tenancy.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { conversationInboxPath } from './inbox-scope';
import { openByPhonePath } from './open-by-phone';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('open a chat by phone (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  const as = (t: TenantFixture, role: FixtureRole) => ({ accountId: t.accountId, userId: t.users[role].userId, role: t.users[role].role });
  const number = async (t: TenantFixture) => (await q<{ id: string }>(
    "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name) VALUES($1,$2,$3,'unused','connected','Second line') RETURNING id::text AS id",
    [t.accountId, t.users.owner.userId, `8${Date.now()}${++serial}`]))[0].id;
  const person = async (t: TenantFixture) => {
    const digits = `9196${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(2, '0')}`;
    const [row] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id",
      [t.accountId, t.users.owner.userId, `+${digits}`]);
    return { id: row.id, digits };
  };
  const chat = async (t: TenantFixture, contactId: string, over: { config?: string; at?: Date; assigned?: string } = {}) => (await q<{ id: string }>(
    `INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at,assigned_agent_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text AS id`,
    [t.accountId, t.users.owner.userId, contactId, over.config ?? t.whatsappConfigId, over.at ?? new Date(), over.assigned ?? null]))[0].id;
  const expected = (id: string) => conversationInboxPath('whatsapp', ['whatsapp'], id);

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21k-open' }); }, 120_000);
  afterEach(async () => {
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [pair.a.accountId]);
    await q('DELETE FROM member_channel_grants WHERE account_id=$1', [pair.a.accountId]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [pair.a.accountId]);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1', [pair.a.accountId]);
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('opens the latest of two chats with the number, in its channel inbox, for a viewer too', async () => {
    const p = await person(pair.a);
    await chat(pair.a, p.id, { at: new Date(Date.now() - 3_600_000) });
    const latest = await chat(pair.a, p.id, { config: await number(pair.a) });
    const path = expected(latest);
    expect(path.startsWith('/whatsapp/')).toBe(true);
    for (const role of ['owner', 'agent', 'viewer'] as const) expect(await openByPhonePath(as(pair.a, role), `+${p.digits.slice(0, 2)} ${p.digits.slice(2)}`), role).toBe(path);
  });

  it('matches the whole number only, and refuses what is not one', async () => {
    const p = await person(pair.a);
    await chat(pair.a, p.id);
    expect(await openByPhonePath(as(pair.a, 'owner'), p.digits.slice(2))).toBe('/inbox?compose=1');
    expect(await openByPhonePath(as(pair.a, 'owner'), `${p.digits}1`)).toBe('/inbox?compose=1');
    for (const raw of ['', '1234567', '0' + p.digits, 42, null, 'x'.repeat(100)]) expect(await openByPhonePath(as(pair.a, 'owner'), raw)).toBe('/inbox');
  });

  it("another workspace's number gets the same answer as an unknown one", async () => {
    const theirs = await person(pair.b);
    await chat(pair.b, theirs.id);
    expect(await openByPhonePath(as(pair.a, 'owner'), theirs.digits)).toBe('/inbox?compose=1');
    expect(await openByPhonePath(as(pair.a, 'owner'), '919999999999')).toBe('/inbox?compose=1');
  });

  it("an agent who may not see the chat (another team's) gets exactly the unknown-number answer", async () => {
    const p = await person(pair.a);
    await chat(pair.a, p.id, { assigned: pair.a.users.admin.userId });
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'",
      [pair.a.accountId]);
    expect(await openByPhonePath(as(pair.a, 'agent'), p.digits)).toBe('/inbox?compose=1');
    expect(await openByPhonePath(as(pair.a, 'agent'), '919999999998')).toBe('/inbox?compose=1');
    // The admin it is assigned to still opens it.
    expect((await openByPhonePath(as(pair.a, 'admin'), p.digits)).startsWith('/whatsapp/')).toBe(true);
  });

  it('an agent limited to another number does not get the chat', async () => {
    const p = await person(pair.a);
    await chat(pair.a, p.id);
    const other = await number(pair.a);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [pair.a.accountId, pair.a.users.agent.userId]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [pair.a.accountId, pair.a.users.agent.userId, other]);
    expect(await openByPhonePath(as(pair.a, 'agent'), p.digits)).toBe('/inbox?compose=1');
    // A chat on the number they have is opened.
    const theirs = await chat(pair.a, p.id, { config: other, at: new Date(Date.now() - 86_400_000) });
    expect(await openByPhonePath(as(pair.a, 'agent'), p.digits)).toBe(conversationInboxPath('whatsapp', ['whatsapp'], theirs));
  });

  it('a member whose numbers are masked gets the unknown-number answer for a hit; an unmasked one opens it', async () => {
    const p = await person(pair.a);
    const id = await chat(pair.a, p.id);
    expect(await openByPhonePath(as(pair.a, 'agent'), p.digits)).toBe(expected(id));
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, pair.a.users.agent.userId]);
    expect(await openByPhonePath(as(pair.a, 'agent'), p.digits)).toBe('/inbox?compose=1');
    expect(await openByPhonePath(as(pair.a, 'agent'), '919999999997')).toBe('/inbox?compose=1');
    // Owners and admins are never masked.
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, pair.a.users.admin.userId]);
    expect(await openByPhonePath(as(pair.a, 'admin'), p.digits)).toBe(expected(id));
  });
});
