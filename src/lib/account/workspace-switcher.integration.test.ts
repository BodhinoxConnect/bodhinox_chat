// The workspace switcher's list (GET /api/account/workspaces without ?slug=) on PostgreSQL with the
// constrained roles: only the caller's own memberships, each workspace's channel summary read inside
// its own tenant, removed numbers and disconnected Instagram accounts left out, and a membership that
// is gone both drops from the list and is refused by switchTenant.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases, getAuthPrisma, getPrisma } from '@/lib/db/prisma';
import { hashPassword } from '@/lib/auth/password';
import { switchTenant } from '@/lib/auth/service';
import type { AuthContext } from '@/lib/auth/session';
import type { AccountRole } from '@/lib/auth/roles';
import { listWorkspaces } from './workspaces';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;

const seed = randomUUID().slice(0, 8);
// Instagram user ids are digits only (instagram_accounts_ig_user_id_check).
const igBase = `9${Date.now()}${Math.floor(Math.random() * 1000)}`;
const W1 = randomUUID(), W2 = randomUUID(), W3 = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const users = [userA, userB];
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

async function session(userId: string, accountId: string, role: AccountRole): Promise<AuthContext> {
  const id = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,account_id,csrf_hash,expires_at) VALUES($1,$2,$3,'x',now()+interval '1 hour')", [id, userId, accountId]);
  return {
    userId, accountId, role, sessionId: id, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    user: { id: userId, email: `${userId}@example.invalid`, user_metadata: { full_name: 'Switcher' } },
  };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('workspace switcher list on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const auth = await getAuthPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (auth[0].role !== 'bodhinox_auth') throw new Error('Requires constrained test auth credentials');
    const hash = await hashPassword('A-long-test-password-42');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) SELECT x, x::text || '@example.invalid', 'Switcher', $2, now() FROM unnest($1::uuid[]) x",
      [users, hash]);
    await q('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3),($4,$5,$6),($7,$8,$9)',
      [W1, `Zeta ${seed}`, userA, W2, `Alpha ${seed}`, userB, W3, `Other ${seed}`, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$2,'agent'),($3,$4,'owner'),($5,$4,'owner')",
      [W1, userA, W2, userB, W3]);
    // W1: a named default number, an unnamed one, and one an admin disconnected (status 'disconnected', token cleared).
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name,is_default) VALUES
      ($1,$4,$5,$6,'enc','connected','Front desk',true),($2,$4,$5,$7,'enc','connected',NULL,false),($3,$4,$5,$8,'','disconnected','Old line',false)`,
      [randomUUID(), randomUUID(), randomUUID(), W1, userA, `pn-${seed}-1`, `pn-${seed}-2`, `pn-${seed}-3`]);
    // W2: one live Instagram account and one disconnected. W3 (not A's): a number and an account.
    await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id,status) VALUES
      ($1,$2,$3,'enc',$4,'active'),($1,$5,$6,'enc',$4,'disconnected'),($7,$8,$9,'enc',$10,'active')`,
      [W2, `${igBase}1`, `live_${seed}`, userB, `${igBase}2`, `gone_${seed}`, W3, `${igBase}3`, `secret_${seed}`, userB]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name) VALUES($1,$2,$3,$4,'enc','connected','Hidden line')",
      [randomUUID(), W3, userB, `pn-${seed}-4`]);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[W1, W2, W3]]);
    await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    await db.end();
    await disconnectDatabases();
  }, 60_000);

  it("lists exactly the caller's workspaces with roles, live channels and current first", async () => {
    const ctx = await session(userA, W1, 'owner');
    const list = await listWorkspaces(ctx);
    expect(list.map((w) => w.accountId)).toEqual([W1, W2]);
    expect(list[0]).toEqual({
      accountId: W1, name: `Zeta ${seed}`, slug: null, role: 'owner', current: true, isDemo: false,
      whatsappNumbers: 2, instagramAccounts: 0, channels: { whatsapp: ['Front desk'], instagram: [] },
    });
    expect(list[1]).toEqual({
      accountId: W2, name: `Alpha ${seed}`, slug: null, role: 'agent', current: false, isDemo: false,
      whatsappNumbers: 0, instagramAccounts: 1, channels: { whatsapp: [], instagram: [`@live_${seed}`] },
    });
    // Nothing of W3, no removed number, no disconnected account, and no ids or tokens anywhere.
    const text = JSON.stringify(list);
    for (const hidden of [W3, `Other ${seed}`, 'Hidden line', `secret_${seed}`, 'Old line', `gone_${seed}`, `pn-${seed}`, igBase, 'enc'])
      expect(text, hidden).not.toContain(hidden);

    // From W2 the order follows the session: W2 first.
    const fromW2 = await listWorkspaces(await session(userA, W2, 'agent'));
    expect(fromW2.map((w) => [w.accountId, w.current])).toEqual([[W2, true], [W1, false]]);
  });

  it('drops a workspace once the membership is removed, and switchTenant refuses it', async () => {
    const ctx = await session(userA, W1, 'owner');
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [W2, userA]);
    expect((await listWorkspaces(ctx)).map((w) => w.accountId)).toEqual([W1]);
    await expect(switchTenant(ctx, W2)).rejects.toMatchObject({ status: 403 });
    // W3 was never A's.
    await expect(switchTenant(ctx, W3)).rejects.toMatchObject({ status: 403 });
  });
});
