// v3.0-g on PostgreSQL: who saves the default alerts for new members, and that they are applied once, only to
// members who joined later, and never over a member's own choice.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { loadMemberAlertDefaults, loadMessageSoundApplyingDefaults, saveMemberAlertDefaults, type MemberAlertDefaults } from './member-alert-defaults';
import { saveMessageSound } from './message-sound';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID(), owner = randomUUID(), ownerB = randomUUID();
const users = [owner, ownerB];
const as = (role: 'owner' | 'admin' | 'agent' | 'viewer', userId = owner, accountId = A): TenantContext => ({ accountId, userId, role });
const DEFAULTS: MemberAlertDefaults = {
  events: [{ event: 'mention', in_app: false, email: true, push: false }, { event: 'sla_breach', in_app: true, email: false, push: true }],
  sound: true, sound_volume: 30,
};
let db: pg.Client;
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

/** A new member of a workspace; `ago` sets how long ago they joined. */
async function join(ago = '0 seconds', accountId = A) {
  const id = randomUUID();
  users.push(id);
  await all("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$1::text || '@example.invalid','New','test-only-hash')", [id]);
  await all("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now() - $3::interval)", [accountId, id, ago]);
  return id;
}
const events = (userId: string) => all('SELECT event, in_app, email, push FROM notification_preferences WHERE user_id=$1 ORDER BY event', [userId]);
const own = async (userId: string) => (await all(`SELECT sound_enabled, sound_volume, alert_defaults_applied_at IS NOT NULL AS applied
  FROM member_preferences WHERE user_id=$1`, [userId]))[0];
const setting = async (accountId = A) => (await all('SELECT * FROM workspace_alert_settings WHERE account_id=$1', [accountId]))[0];

describe.skipIf(!ownerUrl || !appUrl)('default alerts for new members on PostgreSQL (v3.0-g)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('MESSAGE_SOUND_ENABLED', 'true');
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Alerts', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, ownerB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Defaults A',$2),($3,'Defaults B',$4)", [A, owner, B, ownerB]);
  });
  beforeEach(async () => {
    await all('DELETE FROM workspace_alert_settings WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await all("DELETE FROM audit_logs WHERE account_id=$1 AND action='member_alert_defaults.updated'", [A]).catch(() => undefined);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('lets an admin save with one audit row of counts, and refuses an agent', async () => {
    const before = Number((await all("SELECT count(*) FROM audit_logs WHERE account_id=$1 AND action='member_alert_defaults.updated'", [A]))[0].count);
    const saved = await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    expect(saved.defaults).toEqual(DEFAULTS);
    expect(saved.since).not.toBeNull();
    expect(await loadMemberAlertDefaults(as('admin'))).toEqual(saved);
    const audit = await all("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='member_alert_defaults.updated' ORDER BY created_at", [A]);
    expect(audit).toHaveLength(before + 1);
    expect(audit.at(-1)).toEqual({ user_id: owner, metadata: { events: 2, sound: true, cleared: false } });
    // The urgent email list of a workspace that never saved it keeps its default.
    expect((await setting()).instant_events).toHaveLength(7);
    const row = await setting();
    await expect(saveMemberAlertDefaults(as('agent'), null)).rejects.toThrow();
    expect(await setting()).toEqual(row);
  });

  it('applies them once to a member who joined after they were saved', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    const id = await join();
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: true, volume: 30 });
    expect(await events(id)).toEqual(DEFAULTS.events);
    await saveMemberAlertDefaults(as('admin'), { events: [{ event: 'mention', in_app: true, email: true, push: true }], sound: false, sound_volume: 90 });
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: true, volume: 30 });
    expect(await events(id)).toEqual(DEFAULTS.events);
  });

  it('keeps what the member already chose and fills only the rest', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    const id = await join();
    await all("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'mention',true,false,true)", [A, id]);
    await saveMessageSound(as('agent', id), { enabled: false, volume: 55 });
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: false, volume: 55 });
    expect(await events(id)).toEqual([{ event: 'mention', in_app: true, email: false, push: true }, DEFAULTS.events[1]]);
  });

  it('gives nothing to a member who joined before them, now or later', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    const id = await join('1 hour');
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: false, volume: 70 });
    expect(await events(id)).toEqual([]);
    expect(await own(id)).toEqual({ sound_enabled: null, sound_volume: null, applied: true });
  });

  it('marks a member of a workspace without defaults, so later ones do not reach them', async () => {
    const id = await join();
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: false, volume: 70 });
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    // Even if they would count as having joined after.
    await all("UPDATE workspace_alert_settings SET member_defaults_since=now() - interval '1 day' WHERE account_id=$1", [A]);
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: false, volume: 70 });
    expect(await events(id)).toEqual([]);
  });

  it('keeps the start time on an edit, clears it on removal and starts a new one after', async () => {
    const first = await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    expect((await saveMemberAlertDefaults(as('admin'), { ...DEFAULTS, sound: false })).since).toBe(first.since);
    expect(await saveMemberAlertDefaults(as('admin'), null)).toEqual({ defaults: null, since: null });
    expect(await setting()).toMatchObject({ member_default_alerts: null, member_defaults_since: null });
    const again = await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    expect(Date.parse(again.since!)).toBeGreaterThan(Date.parse(first.since!));
  });

  it('keeps workspaces and members apart', async () => {
    await saveMemberAlertDefaults(as('owner', ownerB, B), DEFAULTS);
    const id = await join(), other = await join();
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: false, volume: 70 });
    expect(await events(id)).toEqual([]);
    const admin = as('admin');
    expect(await withTenant(admin, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM workspace_alert_settings WHERE account_id=${B}::uuid`)).toEqual([]);
    expect(await withTenant(admin, (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET member_default_alerts=NULL WHERE account_id=${B}::uuid`)).toBe(0);
    await saveMessageSound(as('agent', other), { enabled: true, volume: 10 });
    expect(await withTenant(as('agent', id), (tx) => tx.$executeRaw`UPDATE member_preferences SET sound_volume=99 WHERE user_id=${other}::uuid`)).toBe(0);
    expect((await own(other)).sound_volume).toBe(10);
  });

  it('skips a stored event that its own switch hides', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    await all(`UPDATE workspace_alert_settings SET member_default_alerts = jsonb_set(jsonb_set(member_default_alerts, '{events,incoming_call}',
      '{"in_app":true,"email":true,"push":true}'), '{events,not_an_event}', '{"in_app":true,"email":true,"push":true}') WHERE account_id=$1`, [A]);
    const id = await join();
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: true, volume: 30 });
    expect(await events(id)).toEqual(DEFAULTS.events);
  });

  it('applies once when two tabs load at the same time', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    const id = await join();
    const sounds = await Promise.all([1, 2, 3].map(() => loadMessageSoundApplyingDefaults(as('agent', id))));
    expect(sounds).toEqual(Array(3).fill({ enabled: true, volume: 30 }));
    expect(await events(id)).toEqual(DEFAULTS.events);
  });

  it('keeps a sound saved before the first load and still fills the events', async () => {
    await saveMemberAlertDefaults(as('admin'), DEFAULTS);
    const id = await join();
    expect(await saveMessageSound(as('agent', id), { enabled: true, volume: 0 })).toEqual({ enabled: true, volume: 0 });
    expect(await loadMessageSoundApplyingDefaults(as('agent', id))).toEqual({ enabled: true, volume: 0 });
    expect(await events(id)).toEqual(DEFAULTS.events);
    await expect(all('UPDATE member_preferences SET sound_volume=101 WHERE user_id=$1', [id])).rejects.toThrow(/sound_volume_check/);
  });
});
