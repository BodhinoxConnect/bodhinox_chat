// [TEN-01] v1.4-p on PostgreSQL: whose sessions an admin or owner sees and ends.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantPair } from '@/test/tenancy/fixtures';
import { listMemberSessions, revokeMemberSession } from './device-sessions';

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01] members’ sessions', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const people: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const caller = (w: 'a' | 'b', role: FixtureRole) => ({ accountId: t[w].accountId, userId: t[w].users[role].userId, role });
  async function session(accountId: string, userId: string): Promise<string> {
    const id = randomUUID();
    await query("INSERT INTO auth_sessions(id,user_id,account_id,csrf_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')", [id, userId, accountId, 'f'.repeat(64)]);
    return id;
  }
  const open = async (id: string) => (await query('SELECT revoked_at IS NULL AS open FROM auth_sessions WHERE id=$1', [id]))[0].open;
  const listed = async (who: ReturnType<typeof caller>) => (await listMemberSessions(who)).map((row) => row.id);

  beforeAll(async () => { t = await createTenantPair({ label: 'member-sessions' }); }, 120_000);
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    if (people.length) await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [people]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('an owner lists and ends a member’s session; one audit row names the workspace, the owner and the member', async () => {
    const agent = t.a.users.agent.userId, id = await session(t.a.accountId, agent), other = await session(t.a.accountId, agent);
    expect((await listMemberSessions(caller('a', 'owner'))).find((row) => row.id === id)).toMatchObject({ userId: agent, role: 'agent', ip: null });
    expect(await revokeMemberSession(caller('a', 'owner'), id, '203.0.113.9')).toBe(true);
    expect([await open(id), await open(other)]).toEqual([false, true]);
    expect(await revokeMemberSession(caller('a', 'owner'), id)).toBe(false);
    expect(await query("SELECT account_id,user_id,metadata,host(ip) AS ip FROM audit_logs WHERE action='auth.member_session_revoked' AND resource_id=$1", [id]))
      .toEqual([{ account_id: t.a.accountId, user_id: t.a.users.owner.userId, metadata: { memberId: agent }, ip: '203.0.113.9' }]);
  });

  it('an owner reaches nothing in another workspace, not even for a person who is in both', async () => {
    const both = randomUUID();
    people.push(both);
    await query("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'In both','x',now())", [both, `${both}@example.invalid`]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'agent'),($2,$3,'agent')", [t.a.accountId, t.b.accountId, both]);
    const inA = await session(t.a.accountId, both), inB = await session(t.b.accountId, both), agentB = await session(t.b.accountId, t.b.users.agent.userId);
    const seen = await listed(caller('a', 'owner'));
    expect(seen).toContain(inA);
    for (const id of [inB, agentB]) {
      expect(seen).not.toContain(id);
      expect(await revokeMemberSession(caller('a', 'owner'), id)).toBe(false);
      expect(await open(id)).toBe(true);
    }
  });

  it('nobody sees or ends a session of the same or a higher role, or their own; agents and viewers see none above them', async () => {
    const otherAdmin = randomUUID();
    people.push(otherAdmin);
    await query("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Second admin','x',now())", [otherAdmin, `${otherAdmin}@example.invalid`]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [t.a.accountId, otherAdmin]);
    const owner = await session(t.a.accountId, t.a.users.owner.userId), admin = await session(t.a.accountId, otherAdmin);
    const ownAdmin = await session(t.a.accountId, t.a.users.admin.userId), viewer = await session(t.a.accountId, t.a.users.viewer.userId);
    for (const [who, ids] of [
      [caller('a', 'admin'), [owner, admin, ownAdmin]],
      [caller('a', 'owner'), [owner]],
      [caller('a', 'viewer'), [owner, admin, viewer]],
    ] as const) {
      const seen = await listed(who);
      for (const id of ids) {
        expect(seen).not.toContain(id);
        expect(await revokeMemberSession(who, id)).toBe(false);
        expect(await open(id)).toBe(true);
      }
    }
    expect(await listed(caller('a', 'admin'))).toContain(viewer);
    expect(await listed(caller('a', 'owner'))).toEqual(expect.arrayContaining([admin, ownAdmin, viewer]));
  });
});
