// Workspace link names (/w/<slug>) on PostgreSQL with the constrained roles: unique case-insensitively,
// generated (with a suffix on collision) or chosen at "Create workspace", set at sign-up, changed only
// by an admin of the workspace (audited), and resolved only among the caller's own memberships.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ send: vi.fn().mockResolvedValue({ accepted: ['integration'] }) }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: mail.send, close: vi.fn() }) } }));

import { disconnectDatabases, getAuthPrisma, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { hashPassword } from '@/lib/auth/password';
import { signup, verifyEmailToken } from '@/lib/auth/service';
import type { AuthContext } from '@/lib/auth/session';
import type { AccountRole } from '@/lib/auth/roles';
import { getWorkspaceSettings, saveWorkspaceSettings } from '@/lib/settings/workspace-settings';
import { createWorkspace, resolveWorkspaceLink } from './workspaces';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;

const seed = randomUUID().slice(0, 8);
const A = randomUUID(), B = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID(), creator = randomUUID();
const users: string[] = [adminA, agentA, ownerB, creator];
const slugA = `links-a-${seed}`, slugB = `links-b-${seed}`;
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

async function session(userId: string, accountId: string, role: AccountRole): Promise<AuthContext> {
  const id = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,account_id,csrf_hash,expires_at) VALUES($1,$2,$3,'x',now()+interval '1 hour')", [id, userId, accountId]);
  return {
    userId, accountId, role, sessionId: id, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    user: { id: userId, email: `${userId}@example.invalid`, user_metadata: { full_name: 'Links' } },
  };
}
const welcomes = (to: string) => mail.send.mock.calls.map((c) => c[0] as { to: string; subject: string; text: string })
  .filter((m) => m.to === to && m.subject === 'Your Bodhinox Connect workspace is ready');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)('workspace link names on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const auth = await getAuthPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (auth[0].role !== 'bodhinox_auth') throw new Error('Requires constrained test auth credentials');
    const hash = await hashPassword('A-long-test-password-42');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) SELECT x, x::text || '@example.invalid', 'Links', $2, now() FROM unnest($1::uuid[]) x",
      [users, hash]);
    await q('INSERT INTO accounts(id,name,owner_user_id,slug) VALUES($1,$2,$3,$4),($5,$6,$7,$8)', [A, 'Links A', adminA, slugA, B, 'Links B', ownerB, slugB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'owner'),($1,$6,'agent')",
      [A, adminA, agentA, B, ownerB, creator]);
  }, 60_000);

  beforeEach(() => {
    Object.assign(process.env, { SMTP_URL: 'smtp://links.integration.invalid', AUTH_EMAIL_FROM: 'integration@example.invalid', APP_URL: 'https://links.integration.test' });
    for (const name of ['NEW_WORKSPACE_PLAN', 'NEW_WORKSPACE_TRIAL_PLAN', 'NEW_WORKSPACE_TRIAL_DAYS']) delete process.env[name];
    mail.send.mockClear();
  });

  afterAll(async () => {
    if (!db) return;
    await q('DELETE FROM accounts WHERE id = ANY($1::uuid[]) OR owner_user_id = ANY($2::uuid[])', [[A, B], users]);
    await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    await db.end();
    await disconnectDatabases();
  }, 60_000);

  it('keeps link names unique case-insensitively and in format, and the previous release can still insert without one', async () => {
    await expect(q('INSERT INTO accounts(id,name,owner_user_id,slug) VALUES($1,$2,$3,$4)', [randomUUID(), 'Dup', ownerB, slugA]))
      .rejects.toMatchObject({ code: '23505' });
    // Upper case and other formats are refused by the database, not only by the app.
    for (const bad of [slugA.toUpperCase(), 'ab', '-abc', 'ab--cd', 'has space'])
      await expect(q('INSERT INTO accounts(id,name,owner_user_id,slug) VALUES($1,$2,$3,$4)', [randomUUID(), 'Bad', ownerB, bad]), bad)
        .rejects.toMatchObject({ code: '23514' });
    const legacy = randomUUID();
    await q('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [legacy, 'Legacy', ownerB]);
    expect((await q('SELECT slug FROM accounts WHERE id=$1', [legacy])).rows[0].slug).toBeNull();
    await q('DELETE FROM accounts WHERE id=$1', [legacy]);
  });

  it('generates a link name at "Create workspace", with a suffix on collision, and welcomes the owner once each', async () => {
    const ctx = await session(creator, A, 'agent');
    const first = await createWorkspace(ctx, `Shop ${seed}`);
    const second = await createWorkspace(ctx, `Shop ${seed}`);
    expect(first.slug).toBe(`shop-${seed}`);
    expect(second.slug).toBe(`shop-${seed}-2`);
    const stored = await q('SELECT id, slug FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY created_at', [[first.accountId, second.accountId]]);
    expect(stored.rows.map((r) => r.slug)).toEqual([first.slug, second.slug]);
    const audit = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='workspace.created'", [second.accountId]);
    expect(audit.rows[0].metadata.slug).toBe(second.slug);
    const sent = welcomes(`${creator}@example.invalid`);
    expect(sent).toHaveLength(2);
    expect(sent[0].text).toContain(`Shop ${seed}`);
    expect(sent[0].text).toContain(`https://links.integration.test/w/${first.slug}`);
    expect(sent[1].text).toContain(`/w/${second.slug}`);
  });

  it('takes a chosen link name, and refuses an invalid, reserved or taken one without creating anything', async () => {
    const ctx = await session(creator, A, 'agent');
    const chosen = `Chosen-${seed}`;
    const created = await createWorkspace(ctx, 'Chosen name', `  ${chosen} `);
    expect(created.slug).toBe(chosen.toLowerCase());
    const before = (await q('SELECT count(*)::int AS n FROM accounts WHERE owner_user_id=$1', [creator])).rows[0].n;
    await expect(createWorkspace(ctx, 'X', 'ab')).rejects.toMatchObject({ code: 'invalid_slug', status: 400 });
    await expect(createWorkspace(ctx, 'X', 'a--b-c')).rejects.toMatchObject({ code: 'invalid_slug', status: 400 });
    await expect(createWorkspace(ctx, 'X', 'admin')).rejects.toMatchObject({ code: 'reserved_slug', status: 400 });
    await expect(createWorkspace(ctx, 'X', 'whatsapp-team')).rejects.toMatchObject({ code: 'reserved_slug', status: 400 });
    // Taken, in any letter case.
    await expect(createWorkspace(ctx, 'X', slugB.toUpperCase())).rejects.toMatchObject({ code: 'slug_taken', status: 409 });
    expect((await q('SELECT count(*)::int AS n FROM accounts WHERE owner_user_id=$1', [creator])).rows[0].n).toBe(before);
  });

  it('lets only an admin change the link name of their own workspace, audited with the old and new names', async () => {
    const asAdmin: TenantContext = { accountId: A, userId: adminA, role: 'admin' };
    const asAgent: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
    const renamed = `links-a2-${seed}`;
    expect((await saveWorkspaceSettings(asAdmin, { slug: renamed })).slug).toBe(renamed);
    expect((await getWorkspaceSettings(asAgent)).slug).toBe(renamed);
    const audit = await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='workspace.slug_changed'", [A]);
    expect(audit.rows).toEqual([{ user_id: adminA, metadata: { old_slug: slugA, new_slug: renamed } }]);
    // An agent cannot (RLS: the UPDATE touches no row) ...
    await expect(saveWorkspaceSettings(asAgent, { slug: `links-agent-${seed}` })).rejects.toThrow();
    // ... A's admin cannot take B's name, and B's row is neither changed nor visible from A.
    await expect(saveWorkspaceSettings(asAdmin, { slug: slugB })).rejects.toMatchObject({ code: 'slug_taken' });
    expect((await q('SELECT slug FROM accounts WHERE id=$1', [B])).rows[0].slug).toBe(slugB);
    expect(await withTenant(asAdmin, (tx) => tx.$queryRaw<{ slug: string }[]>`SELECT slug FROM accounts WHERE id=${B}::uuid`)).toEqual([]);
    expect((await getWorkspaceSettings(asAdmin)).slug).toBe(renamed);
    await saveWorkspaceSettings(asAdmin, { slug: slugA });
  });

  it('resolves a link only among the caller\'s memberships; a non-member and an unknown name look the same', async () => {
    const inA = await session(agentA, A, 'agent');
    expect(await resolveWorkspaceLink(inA, slugA)).toEqual({ accountId: A, name: 'Links A', current: true });
    expect(await resolveWorkspaceLink(inA, slugA.toUpperCase())).toEqual({ accountId: A, name: 'Links A', current: true });
    // creator is a member of A while their session is in another workspace: offered, not switched.
    const elsewhere = await session(creator, B, 'agent');
    expect(await resolveWorkspaceLink(elsewhere, slugA)).toEqual({ accountId: A, name: 'Links A', current: false });
    const nonMember = await resolveWorkspaceLink(inA, slugB);
    const unknown = await resolveWorkspaceLink(inA, `nobody-${seed}`);
    expect(nonMember).toBeNull();
    expect(unknown).toEqual(nonMember);
    for (const bad of ['', 'ab', 'login', '../x', null]) expect(await resolveWorkspaceLink(inA, bad)).toBeNull();
    // The session stays where it was: resolving never switches.
    expect((await q('SELECT account_id FROM auth_sessions WHERE id=$1', [elsewhere.sessionId])).rows[0].account_id).toBe(B);
  });

  it('gives the sign-up workspace a link name and welcomes the owner once, when the email is verified', async () => {
    const address = `links-${seed}-${randomUUID().slice(0, 6)}@example.invalid`;
    const password = 'A-long-test-password-42';
    await signup({ email: address, password, fullName: 'Links Signup' });
    const user = (await q('SELECT id FROM auth_users WHERE email=$1', [address])).rows[0].id as string;
    users.push(user);
    const personal = (await q('SELECT slug FROM accounts WHERE owner_user_id=$1', [user])).rows;
    expect(personal).toHaveLength(1);
    expect(personal[0].slug).toMatch(/^links-signup-s-workspace(-\d+)?$/);
    expect(welcomes(address)).toHaveLength(0);
    const verify = mail.send.mock.calls.map((c) => c[0] as { to: string; text: string }).findLast((m) => m.to === address)!;
    const token = new URL(verify.text.match(/https:\/\/\S+/)![0]).searchParams.get('token')!;
    await verifyEmailToken(token, password);
    const sent = welcomes(address);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain(`https://links.integration.test/w/${personal[0].slug}`);
  });

  it('names the sign-up workspace after the business name and refuses one that is too long', async () => {
    const address = `biz-${seed}-${randomUUID().slice(0, 6)}@example.invalid`;
    await signup({ email: address, password: 'A-long-test-password-42', fullName: 'Biz Owner', workspaceName: '  Bloom   Boutique ' });
    const user = (await q('SELECT id FROM auth_users WHERE email=$1', [address])).rows[0].id as string;
    users.push(user);
    const made = (await q('SELECT name, slug FROM accounts WHERE owner_user_id=$1', [user])).rows;
    expect(made).toHaveLength(1);
    expect(made[0].name).toBe('Bloom Boutique');
    expect(made[0].slug).toMatch(/^bloom-boutique(-\d+)?$/);
    const long = `long-${seed}-${randomUUID().slice(0, 6)}@example.invalid`;
    await expect(signup({ email: long, password: 'A-long-test-password-42', fullName: 'Biz Owner', workspaceName: 'x'.repeat(101) })).rejects.toMatchObject({ status: 400 });
    expect((await q('SELECT 1 FROM auth_users WHERE email=$1', [long])).rows).toHaveLength(0);
  });

  it('never fails creation when the welcome email cannot be sent, and skips it without SMTP', async () => {
    const ctx = await session(creator, A, 'agent');
    mail.send.mockRejectedValueOnce(Object.assign(new Error('smtp down'), { code: 'ECONNECTION' }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const created = await createWorkspace(ctx, `Mail down ${seed}`);
    expect(created.slug).toBe(`mail-down-${seed}`);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(`${creator}@example.invalid`);
    errors.mockRestore();
    delete process.env.SMTP_URL;
    await createWorkspace(ctx, `No smtp ${seed}`);
    expect(mail.send).toHaveBeenCalledTimes(1);
  });
});
