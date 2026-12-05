/// <reference types="vite/client" />
// Announcements (migration 20270102000000_usage_alerts_announcements) on PostgreSQL: only the platform
// role creates, ends and lists them (each with a reason and a platform audit row); the database refuses
// bad text, non-https links, bad dates and unknown plans; a workspace member sees only live
// announcements for the plan their workspace resolves to, never scheduled or ended ones; a dismissal is
// per member and workspace, only for a dismissible announcement the member can see, and the only thing
// recorded about readers; tenant roles cannot read the table or run the console functions.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { dismissAnnouncement, workspaceAnnouncements } from '@/lib/announcements/workspace';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import type { PlatformAdmin } from '@/types/platform';
import { createAnnouncement, endAnnouncement, listAnnouncements, parseAnnouncementInput, type AnnouncementInput } from './announcements';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const pool = () => fixtureOwnerPool();
const tag = randomUUID().slice(0, 8);
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `ops-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: randomUUID() };
const hour = (n: number) => new Date(Date.now() + n * 3_600_000);

async function subscribe(accountId: string, plan: string) {
  await pool().query(`INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id)
    SELECT $1::uuid, p.id, 'active', v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id=$2
    ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, status='active', plan_version_id=EXCLUDED.plan_version_id`, [accountId, plan]);
}

const input = (over: Partial<AnnouncementInput> = {}): AnnouncementInput => ({
  title: `Scheduled maintenance ${tag}`, body: 'Sending pauses for ten minutes.\nInbound keeps working.', link: 'https://status.bodhinox.test/x',
  audience: null, startsAt: null, endsAt: hour(24), dismissible: true, reason: 'Planned database upgrade window', ...over,
});

const member = (t: TenantFixture, role: 'owner' | 'admin' | 'agent' | 'viewer' = 'owner') =>
  ({ ...t.users[role].context, userId: t.users[role].userId });
const titles = async (t: TenantFixture, role: 'owner' | 'admin' | 'agent' | 'viewer' = 'owner') =>
  (await workspaceAnnouncements(member(t, role))).map((a) => a.title).filter((x) => x.endsWith(tag) || x.includes(tag));

describe.skipIf(!databases || !platformUrl)('announcements on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  const made: string[] = [];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'announce' });
    ({ a, b } = pair);
    await subscribe(a.accountId, 'free');
    await subscribe(b.accountId, 'pro');
  }, 60000);
  afterAll(async () => {
    // The platform audit log is append-only: its rows stay (tagged with this run's admin email).
    if (made.length) await pool().query('DELETE FROM platform_announcements WHERE id = ANY($1::uuid[])', [made]);
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('creates through the platform role with an audit row, and shows it to the plan it names', async () => {
    const all = await createAnnouncement(ops, input({ title: `For everyone ${tag}` }));
    const pro = await createAnnouncement(ops, input({ title: `For Growth ${tag}`, audience: ['pro'], dismissible: false, link: null }));
    made.push(all.id, pro.id);
    expect(all).toMatchObject({ status: 'active', audience: null, dismissible: true, createdByEmail: ops.email });
    expect(pro.audience).toEqual(['pro']);

    const audit = (await pool().query("SELECT action, target_ref, reason, detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at",
      [ops.email])).rows;
    expect(audit.map((r) => [r.action, r.target_ref])).toEqual([['announcement.created', all.id], ['announcement.created', pro.id]]);
    expect(audit[0].reason).toBe('Planned database upgrade window');
    expect(audit[1].detail).toMatchObject({ audience_plan: ['pro'], dismissible: false, has_link: false });

    expect(await titles(a)).toEqual([`For everyone ${tag}`]);
    expect((await titles(b)).sort()).toEqual([`For Growth ${tag}`, `For everyone ${tag}`].sort());
    // Every member of the workspace sees it, whatever their role.
    expect((await titles(b, 'viewer')).sort()).toEqual([`For Growth ${tag}`, `For everyone ${tag}`].sort());
    // A member's read carries the announcement's text and link only.
    const seen = (await workspaceAnnouncements(member(a))).find((x) => x.id === all.id);
    expect(Object.keys(seen ?? {}).sort()).toEqual(['body', 'dismissible', 'id', 'link', 'title']);
    expect(seen?.link).toBe('https://status.bodhinox.test/x');
    expect((await listAnnouncements()).some((x) => x.id === pro.id)).toBe(true);
  });

  it('shows nothing scheduled for later, ended early or past its end', async () => {
    const later = await createAnnouncement(ops, input({ title: `Later ${tag}`, startsAt: hour(2), endsAt: hour(5) }));
    const early = await createAnnouncement(ops, input({ title: `Ended early ${tag}` }));
    made.push(later.id, early.id);
    expect(later.status).toBe('scheduled');
    const ended = await endAnnouncement(ops, early.id, 'Maintenance finished early');
    expect(ended).toMatchObject({ changed: true, announcement: { status: 'ended', endedByEmail: ops.email } });
    // Ending again changes nothing and writes no second audit row.
    expect((await endAnnouncement(ops, early.id, 'Maintenance finished early')).changed).toBe(false);
    expect((await pool().query("SELECT count(*)::int AS n FROM platform_audit_log WHERE admin_email=$1 AND action='announcement.ended'", [ops.email])).rows[0].n).toBe(1);
    // An announcement whose end time passed (written directly: the console never back-dates).
    const past = (await pool().query(`INSERT INTO platform_announcements(title, starts_at, ends_at, created_by_email)
      VALUES ($1, now() - interval '2 hours', now() - interval '1 hour', $2) RETURNING id`, [`Past ${tag}`, ops.email])).rows[0].id;
    made.push(past);
    for (const t of [a, b]) {
      const shown = await titles(t);
      for (const hidden of [`Later ${tag}`, `Ended early ${tag}`, `Past ${tag}`]) expect(shown).not.toContain(hidden);
    }
  });

  it('records a dismissal per member and workspace, only for one they can see and dismiss', async () => {
    const all = made[0];
    const pro = made[1];
    expect(await dismissAnnouncement(member(b), all)).toBe(true);
    expect(await dismissAnnouncement(member(b), all)).toBe(true);
    expect(await titles(b)).toEqual([`For Growth ${tag}`]);
    // The admin of the same workspace and the other workspace's owner still see it.
    expect(await titles(b, 'admin')).toContain(`For everyone ${tag}`);
    expect(await titles(a)).toContain(`For everyone ${tag}`);
    // Not dismissible, not for this plan, or unknown: nothing is recorded.
    expect(await dismissAnnouncement(member(b), pro)).toBe(false);
    expect(await dismissAnnouncement(member(a), pro)).toBe(false);
    expect(await dismissAnnouncement(member(a), randomUUID())).toBe(false);
    const rows = (await pool().query('SELECT account_id::text AS account_id, user_id::text AS user_id FROM announcement_dismissals WHERE announcement_id = ANY($1::uuid[])',
      [made])).rows;
    expect(rows).toEqual([{ account_id: b.accountId, user_id: b.users.owner.userId }]);
  });

  it('lets the database refuse bad announcements', async () => {
    const refused = (over: Partial<AnnouncementInput>) => createAnnouncement(ops, input(over)).then(() => null, (e: { code?: string }) => e.code);
    expect(await refused({ reason: 'too short' })).toBe('reason_required');
    expect(await refused({ link: 'http://plain.example.test' })).toBe('invalid_announcement');
    expect(await refused({ link: 'javascript:alert(1)' })).toBe('invalid_announcement');
    expect(await refused({ title: 'x'.repeat(81) })).toBe('invalid_announcement');
    expect(await refused({ body: 'y'.repeat(301) })).toBe('invalid_announcement');
    expect(await refused({ startsAt: hour(5), endsAt: hour(2) })).toBe('invalid_announcement');
    expect(await refused({ endsAt: hour(-1) })).toBe('invalid_announcement');
    expect(await refused({ audience: ['no_such_plan'] })).toBe('unknown_plan');
    expect((await endAnnouncement(ops, randomUUID(), 'No such announcement here').then(() => null, (e: { code?: string }) => e.code))).toBe('unknown_announcement');
    // The request parser refuses the same before any call.
    expect(parseAnnouncementInput({ title: 'Hi', audience: 'all', endsAt: hour(1).toISOString(), dismissible: true, reason: 'Long enough reason', link: 'http://x.test' })).toBeNull();
    expect(parseAnnouncementInput({ title: 'Hi', audience: 'all', endsAt: hour(1).toISOString(), dismissible: true, reason: 'Long enough reason', extra: 1 })).toBeNull();
  });

  it('keeps the table and the console functions away from tenant roles, and the tenant read away from the console', async () => {
    const app = new pg.Client({ connectionString: databases!.app });
    const worker = new pg.Client({ connectionString: databases!.worker });
    const platform = new pg.Client({ connectionString: platformUrl });
    await Promise.all([app.connect(), worker.connect(), platform.connect()]);
    try {
      const denied = expect.objectContaining({ code: '42501' });
      for (const client of [app, worker, platform]) await expect(client.query('SELECT count(*) FROM platform_announcements')).rejects.toEqual(denied);
      for (const client of [app, worker]) {
        await expect(client.query('SELECT crm_platform_announcements(10)')).rejects.toEqual(denied);
        await expect(client.query("SELECT crm_platform_announcement_end('x@y.test', 'reason long enough', gen_random_uuid())")).rejects.toEqual(denied);
        await expect(client.query('SELECT * FROM crm_platform_near_limits(10)')).rejects.toEqual(denied);
      }
      await expect(platform.query('SELECT * FROM crm_workspace_announcements()')).rejects.toEqual(denied);
      await expect(worker.query('SELECT * FROM crm_workspace_announcements()')).rejects.toEqual(denied);
      // Without a workspace in the transaction the tenant read returns nothing.
      expect((await app.query('SELECT * FROM crm_workspace_announcements()')).rows).toEqual([]);
      // A member cannot write a dismissal for someone else.
      await app.query('BEGIN');
      try {
        await app.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [b.accountId, b.users.admin.userId]);
        await expect(app.query('INSERT INTO announcement_dismissals(account_id,user_id,announcement_id) VALUES ($1,$2,$3)',
          [b.accountId, b.users.owner.userId, made[0]])).rejects.toMatchObject({ code: '42501' });
      } finally {
        await app.query('ROLLBACK');
      }
    } finally {
      await Promise.all([app.end(), worker.end(), platform.end()]);
    }
  });
});
