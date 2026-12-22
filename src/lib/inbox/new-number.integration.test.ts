/// <reference types="vite/client" />
// ie-c on a real PostgreSQL: the contact for a typed new number. One contact per number, masked members always refused, tenancy, blocked, plan limit.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { PlanLimitError } from '@/lib/billing/entitlements';
import { createScopedClient } from '@/lib/data/server';
import type { QuerySpec } from '@/lib/data/types';
import { disconnectDatabases } from '@/lib/db/prisma';
import { executeQuery } from '@/lib/repositories/crm';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { contactForNewNumber, NewNumberError, newNumberAvailable } from './open-by-phone';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('a contact for a typed new number (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  const planId = `iec_${Date.now().toString(36)}`;
  const as = (t: TenantFixture, role: FixtureRole) => ({ accountId: t.accountId, userId: t.users[role].userId, role: t.users[role].role });
  const add = (t: TenantFixture, role: FixtureRole, raw: unknown) => contactForNewNumber(createScopedClient(as(t, role)), as(t, role), raw);
  const code = (work: Promise<unknown>) => work.then(() => null, (e) => (e instanceof NewNumberError ? e.code : e));
  const digits = () => `9197${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(2, '0')}`;
  const count = async (t: TenantFixture) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [t.accountId]))[0].n;
  const save = async (t: TenantFixture, number: string, blocked = false) => (await q<{ id: string }>(
    'INSERT INTO contacts(account_id,user_id,name,phone,blocked_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END) RETURNING id::text AS id',
    [t.accountId, t.users.owner.userId, 'Asha', `+${number}`, blocked]))[0].id;
  const mask = (role: FixtureRole) => q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, pair.a.users[role].userId]);

  beforeAll(async () => { pair = await createTenantPair({ label: 'iec-new' }); }, 120_000);
  afterEach(async () => {
    delete process.env.INBOX_NEW_NUMBER_ENABLED;
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1', [pair.a.accountId]);
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await q('DELETE FROM plans WHERE id=$1', [planId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('saves an unknown number once, as the agent, and finds it again', async () => {
    const number = digits();
    const first = await add(pair.a, 'agent', `+${number.slice(0, 2)} ${number.slice(2)}`);
    expect(first.created).toBe(true);
    // No name: a name is never masked, so the number must not be stored as one.
    expect(await q('SELECT account_id::text AS account, user_id::text AS "user", phone_normalized AS phone, name FROM contacts WHERE id=$1', [first.contactId]))
      .toEqual([{ account: pair.a.accountId, user: pair.a.users.agent.userId, phone: number, name: null }]);
    expect(await add(pair.a, 'agent', `+${number}`)).toEqual({ contactId: first.contactId, created: false, phone: number });
    await mask('agent');
    // As the browser reads it (the last argument): the path that masks numbers.
    const read = await executeQuery({ resource: 'contacts', operation: 'select', filters: [{ field: 'id', op: 'eq', value: first.contactId }] } as QuerySpec,
      as(pair.a, 'agent'), true);
    expect(read.error).toBeNull();
    expect(JSON.stringify(read.data)).toContain(first.contactId);
    expect(JSON.stringify(read.data)).not.toContain(number);
  });

  it('finds a contact saved with a trunk zero and says which number it has', async () => {
    // Not starting with 0: a second zero would not be read as the trunk zero.
    const tail = `6${digits().slice(-7)}`;
    const id = await save(pair.a, `3700${tail}`);
    expect(await add(pair.a, 'agent', `+370${tail}`)).toEqual({ contactId: id, created: false, phone: `3700${tail}` });
  });

  it('is not offered when the send would be refused: replies blocked, the demo, no number of theirs, none connected', async () => {
    process.env.INBOX_NEW_NUMBER_ENABLED = 'true';
    const { accountId, users } = pair.a;
    const available = () => newNumberAvailable(as(pair.a, 'agent'));
    expect(await available()).toBe(true);
    try {
      await q('INSERT INTO account_lifecycle(account_id,block_manual) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET block_manual=true', [accountId]);
      expect(await available()).toBe(false);
      await q('UPDATE account_lifecycle SET block_manual=false WHERE account_id=$1', [accountId]);
      await q('UPDATE accounts SET is_demo=true WHERE id=$1', [accountId]);
      expect(await available()).toBe(false);
      await q('UPDATE accounts SET is_demo=false WHERE id=$1', [accountId]);
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountId, users.agent.userId]);
      expect(await available()).toBe(false);
      expect(await newNumberAvailable(as(pair.a, 'admin'))).toBe(true);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [accountId]);
      expect(await available()).toBe(true);
      await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE account_id=$1", [accountId]);
      expect(await available()).toBe(false);
    } finally {
      await q('UPDATE account_lifecycle SET block_manual=false WHERE account_id=$1', [accountId]);
      await q('UPDATE accounts SET is_demo=false WHERE id=$1', [accountId]);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [accountId]);
      await q("UPDATE whatsapp_config SET status='connected', access_token='x' WHERE account_id=$1", [accountId]);
    }
  });

  it('two requests at once make one contact', async () => {
    const number = digits();
    const before = await count(pair.a);
    const both = await Promise.all([add(pair.a, 'agent', `+${number}`), add(pair.a, 'admin', `+${number}`)]);
    expect(both[0].contactId).toBe(both[1].contactId);
    expect(both.filter((r) => r.created)).toHaveLength(1);
    expect(await count(pair.a)).toBe(before + 1);
  });

  it('a masked member gets the same refusal for a saved, an unknown, a blocked and an invalid number, and nothing is written', async () => {
    process.env.INBOX_NEW_NUMBER_ENABLED = 'true';
    const saved = digits(), blocked = digits();
    await save(pair.a, saved);
    await save(pair.a, blocked, true);
    expect(await newNumberAvailable(as(pair.a, 'agent'))).toBe(true);
    await mask('agent');
    const before = await count(pair.a);
    for (const raw of [`+${saved}`, `+${digits()}`, `+${blocked}`, 'garbage', undefined]) expect(await code(add(pair.a, 'agent', raw)), String(raw)).toBe('phone_masked');
    expect(await count(pair.a)).toBe(before);
    expect(await newNumberAvailable(as(pair.a, 'agent'))).toBe(false);
    // Owners and admins are never masked; a viewer may not write.
    await mask('admin');
    expect(await newNumberAvailable(as(pair.a, 'admin'))).toBe(true);
    expect((await add(pair.a, 'admin', `+${saved}`)).created).toBe(false);
    expect(await newNumberAvailable(as(pair.a, 'viewer'))).toBe(false);
    delete process.env.INBOX_NEW_NUMBER_ENABLED;
    expect(await newNumberAvailable(as(pair.a, 'owner'))).toBe(false);
  });

  it("another workspace's contact with the number is never found or changed", async () => {
    const number = digits();
    const theirs = await save(pair.b, number, true);
    const before = await q('SELECT * FROM contacts WHERE id=$1', [theirs]);
    const mine = await add(pair.a, 'agent', `+${number}`);
    expect(mine).toMatchObject({ created: true });
    expect(mine.contactId).not.toBe(theirs);
    expect(await q('SELECT * FROM contacts WHERE id=$1', [theirs])).toEqual(before);
  });

  it('refuses a blocked contact, and a number without + or not a number', async () => {
    const number = digits();
    await save(pair.a, number, true);
    const before = await count(pair.a);
    expect(await code(add(pair.a, 'agent', `+${number}`))).toBe('contact_blocked');
    for (const raw of ['9876543210', '', '+12', 42, null, `+${number}${' '.repeat(80)}`]) expect(await code(add(pair.a, 'agent', raw)), String(raw)).toBe('invalid_phone');
    expect(await count(pair.a)).toBe(before);
  });

  it("stops at the plan's contact limit; a saved number is still found", async () => {
    const saved = digits();
    const id = await save(pair.a, saved);
    const before = await count(pair.a);
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'ie-c plan','{}',$2)", [planId, JSON.stringify({ contacts: before })]);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')
      ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,status='active'`, [pair.a.accountId, planId]);
    expect(await code(add(pair.a, 'agent', `+${digits()}`))).toBeInstanceOf(PlanLimitError);
    expect(await count(pair.a)).toBe(before);
    expect(await add(pair.a, 'agent', `+${saved}`)).toEqual({ contactId: id, created: false, phone: saved });
  });
});
