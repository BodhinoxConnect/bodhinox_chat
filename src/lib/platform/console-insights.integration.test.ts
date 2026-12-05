// Console insights on a real PostgreSQL: Bodhinox's own subscription revenue
// (MRR per currency from active paid plans, demo excluded, unpriced counted
// apart, the last 30 days' moves), one-click trial extension through the
// audited set-subscription path, private workspace notes (author-only delete,
// audited by length, never in the workspace's own trail), the audit list with
// workspace names, and failed-job dismissals (an acknowledgement that never
// changes the job, refused for an uncertain send, hidden by default, cleared by
// a new failure; requeue still works). Every new function runs for
// bodhinox_platform only. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import type { PlatformAdmin, PlatformRevenue } from '@/types/platform';
import { platformAuditList, platformFailedJobs, platformRevenue, platformSetSubscription } from './db';
import { dismissFailedJob, requeueFailedJob } from './health';
import { addNote, deleteNote, listNotes } from './notes';
import { extendTrial } from './subscription';
import { exportTenants } from './tenant-export';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;

const tag = randomUUID().slice(0, 8);
const hi = `rvh_${tag}`, lo = `rvl_${tag}`, bare = `rvb_${tag}`;
const admin = (name: string): PlatformAdmin => ({ userId: randomUUID(), sessionId: randomUUID(), email: `${name}-${tag}@bodhinox.test`, role: 'super_admin',
  owner: true, accountId: randomUUID() });
const ops = admin('ops'), other = admin('other');
const ids = { monthly: randomUUID(), yearly: randomUUID(), unpriced: randomUUID(), activated: randomUUID(), upgraded: randomUUID(),
  downgraded: randomUUID(), cancel: randomUUID(), trial: randomUUID(), billed: randomUUID(), active: randomUUID(), demo: randomUUID() };
const user = randomUUID();
const FUNCTIONS = ['crm_platform_revenue()', 'crm_platform_extend_trial(uuid,text,integer,text,timestamptz)', 'crm_platform_notes(uuid)',
  'crm_platform_note_add(uuid,text,text)', 'crm_platform_note_delete(uuid,text)', 'crm_platform_audit_entries(uuid,timestamptz,uuid,integer)',
  'crm_platform_dismiss_job(uuid,text,text)', 'crm_platform_failed_jobs(integer,boolean)'];
const UNCERTAIN = 'Provider send outcome requires reconciliation';
let owner: pg.Client, platform: pg.Client;
let before: PlatformRevenue;
let demoSeeded = false;

const n = async (sql: string, values: unknown[]) => Number((await owner.query(sql, values)).rows[0].n);
const day = (d: number) => new Date(Date.now() + d * 86_400_000);
const request = () => new Request('https://app.test/api/platform/tenants/export', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9' } });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform console insights on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [owner, platform]) await c.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    before = await platformRevenue();
    const q = (sql: string, values: unknown[]) => owner.query(sql, values);
    await q(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Rev high',971,'{}','{}'),($2,'Rev low',970,'{}','{}'),($3,'Rev bare',969,'{}','{}')`,
      [hi, lo, bare]);
    for (const p of [hi, lo, bare]) await q("INSERT INTO plan_versions(plan_id,version,features,limits) VALUES($1,1,'{}','{}')", [p]);
    // XTS (the ISO test currency) keeps these amounts apart from any other price in the database.
    await q(`INSERT INTO plan_prices(plan,"interval",currency,amount_minor,provider,provider_plan_id) VALUES
      ($1,'month','XTS',120000,'razorpay',$3),($1,'year','XTS',1200000,'razorpay',$4),($2,'month','XTS',50000,'razorpay',$5)`,
    [hi, lo, `plan_${tag}_1`, `plan_${tag}_2`, `plan_${tag}_3`]);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Insights owner','test-only-hash')", [user, `${user}@example.invalid`]);
    const demoExists = (await owner.query('SELECT count(*)::int AS n FROM accounts WHERE is_demo')).rows[0].n > 0;
    for (const [key, id] of Object.entries(ids)) {
      if (key === 'demo' && demoExists) continue;
      await q('INSERT INTO accounts(id,name,owner_user_id,is_demo) VALUES($1,$2,$3,$4)', [id, `Insights ${tag} ${key}`, user, key === 'demo']);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, user]);
    }
    demoSeeded = !demoExists;
    const sub = (id: string, plan: string, status: string, iv: string | null, extra: Record<string, unknown> = {}) => {
      const cols = Object.keys(extra);
      return q(`INSERT INTO account_subscriptions(account_id,plan_id,status,"interval"${cols.map((c) => `,${c}`).join('')})
        VALUES($1,$2,$3,$4${cols.map((_, i) => `,$${i + 5}`).join('')})`, [id, plan, status, iv, ...Object.values(extra)]);
    };
    await sub(ids.monthly, hi, 'active', 'month');
    await sub(ids.yearly, hi, 'active', 'year');
    await sub(ids.unpriced, bare, 'active', 'month');
    await sub(ids.activated, lo, 'active', null);
    await sub(ids.upgraded, hi, 'active', 'month');
    await sub(ids.downgraded, lo, 'active', 'month');
    await sub(ids.cancel, hi, 'active', 'month');
    await sub(ids.trial, 'pro', 'trialing', null, { trial_ends_at: day(2) });
    await sub(ids.billed, 'pro', 'trialing', null, { trial_ends_at: day(2), provider_subscription_id: `sub_${tag}` });
    await sub(ids.active, 'free', 'active', null);
    if (demoSeeded) await sub(ids.demo, hi, 'active', 'month');
    // Moves of the last 30 days: a processed activation, an upgrade and a downgrade confirmed by the provider; an old one is outside.
    await q(`INSERT INTO billing_events(account_id,provider,event_id,type,processed_at,received_at) VALUES
      ($1,'razorpay',$2,'subscription.activated',now(),now()-interval '2 days'),
      ($1,'razorpay',$3,'subscription.activated',now(),now()-interval '40 days'),
      ($4,'razorpay',$5,'subscription.activated',NULL,now())`, [ids.activated, `ev1_${tag}`, `ev2_${tag}`, ids.monthly, `ev3_${tag}`]);
    await q(`INSERT INTO billing_intents(account_id,kind,plan,"interval",at,status,updated_at) VALUES
      ($1,'change_plan',$3,'month','now','completed',now()-interval '1 day'),($2,'change_plan',$4,'month','period_end','completed',now()),
      ($2,'change_plan',$4,'month','now','rejected',now())`, [ids.upgraded, ids.downgraded, hi, lo]);
  });

  afterAll(async () => {
    if (owner) {
      const all = Object.values(ids);
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [all]);
      await owner.query('DELETE FROM billing_events WHERE account_id = ANY($1::uuid[])', [all]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [all]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.query('DELETE FROM plan_prices WHERE plan = ANY($1)', [[hi, lo, bare]]);
      await owner.query('DELETE FROM plan_versions WHERE plan_id = ANY($1)', [[hi, lo, bare]]);
      await owner.query('DELETE FROM plans WHERE id = ANY($1)', [[hi, lo, bare]]);
      // platform_audit_log is append-only by design: its test rows stay.
    }
    for (const c of [owner, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it("totals Bodhinox's monthly revenue per currency and counts the last 30 days' moves", async () => {
    // A manual cancellation through the audited set-subscription path.
    await platformSetSubscription({ accountId: ids.cancel, adminEmail: ops.email, reason: 'Customer asked to stop', plan: hi, status: 'cancelled',
      trialEndsAt: null, currentPeriodEnd: null, payment: null });
    const after = await platformRevenue();
    const d = (k: keyof PlatformRevenue) => (after[k] as number) - (before[k] as number);
    expect(after.pricesSet).toBe(true);
    // Monthly 1,200.00 twice (monthly + the upgraded one) + a yearly 12,000.00 as 1,000.00 a month + Rev low 500.00 twice; cancelled and demo not counted.
    expect((after.mrrMinor.XTS ?? 0) - (before.mrrMinor.XTS ?? 0)).toBe(120000 * 2 + 100000 + 50000 * 2);
    // monthly, yearly, unpriced, activated, upgraded, downgraded (the cancelled one, the demo and the trials are not paid subscriptions).
    expect(d('paidSubscriptions')).toBe(6);
    // Rev bare has no price; Rev low has no yearly price but its workspace has no interval, which counts as monthly.
    expect(d('unpriced')).toBe(1);
    expect(d('newPaid30d')).toBe(1);
    expect(d('upgrades30d')).toBe(1);
    expect(d('downgrades30d')).toBe(1);
    expect(d('cancellations30d')).toBe(1);
    const raw = (await platform.query('SELECT crm_platform_revenue() AS r', [])).rows[0].r;
    expect(Object.keys(raw).sort()).toEqual(['cancellations_30d', 'downgrades_30d', 'mrr_minor', 'new_paid_30d', 'paid_subscriptions', 'prices_set',
      'unpriced', 'upgrades_30d']);
  });

  it('extends a provider-less trial by 7 or 14 days through the audited path, once per seen end date', async () => {
    const seen: Date = (await owner.query('SELECT trial_ends_at FROM account_subscriptions WHERE account_id=$1', [ids.trial])).rows[0].trial_ends_at;
    const result = await extendTrial(ops, ids.trial, { days: 7, reason: 'Owner asked for one more week', trialEndsAt: seen.toISOString() });
    expect(result).toMatchObject({ changed: true, after: { status: 'trialing', plan_id: 'pro' } });
    const row = (await owner.query('SELECT status, plan_id, trial_ends_at FROM account_subscriptions WHERE account_id=$1', [ids.trial])).rows[0];
    expect(row.trial_ends_at.getTime() - seen.getTime()).toBe(7 * 86_400_000);
    expect(await n("SELECT count(*) AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed' AND reason=$2",
      [ids.trial, 'Owner asked for one more week'])).toBe(1);
    expect(await n("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='subscription.admin_changed'", [ids.trial])).toBe(1);
    // The same click again (old end date) is refused instead of adding another week.
    await expect(extendTrial(ops, ids.trial, { days: 7, reason: 'Owner asked for one more week', trialEndsAt: seen.toISOString() }))
      .rejects.toMatchObject({ platformCode: 'stale_version', status: 409 });
    await extendTrial(ops, ids.trial, { days: 14, reason: 'Two more weeks for the pilot', trialEndsAt: row.trial_ends_at.toISOString() });
    const later = (await owner.query('SELECT trial_ends_at FROM account_subscriptions WHERE account_id=$1', [ids.trial])).rows[0].trial_ends_at;
    expect(later.getTime() - seen.getTime()).toBe(21 * 86_400_000);
    // A provider-billed trial, an active plan and a missing workspace are refused; so are other lengths and short reasons.
    const end = day(2).toISOString();
    await expect(extendTrial(ops, ids.billed, { days: 7, reason: 'Owner asked for one more week', trialEndsAt: end }))
      .rejects.toMatchObject({ platformCode: 'trial_not_extendable' });
    await expect(extendTrial(ops, ids.active, { days: 7, reason: 'Owner asked for one more week', trialEndsAt: end }))
      .rejects.toMatchObject({ platformCode: 'trial_not_extendable' });
    await expect(extendTrial(ops, randomUUID(), { days: 7, reason: 'Owner asked for one more week', trialEndsAt: end }))
      .rejects.toMatchObject({ platformCode: 'unknown_account' });
    await expect(platform.query('SELECT crm_platform_extend_trial($1,$2,30,$3,$4)', [ids.trial, ops.email, 'Owner asked for one more week', later]))
      .rejects.toThrow(/invalid_duration/);
    await expect(platform.query('SELECT crm_platform_extend_trial($1,$2,7,$3,$4)', [ids.trial, ops.email, 'short', later]))
      .rejects.toThrow(/reason_required/);
    expect(await n('SELECT count(*) AS n FROM account_subscriptions WHERE account_id=$1 AND provider_subscription_id=$2', [ids.billed, `sub_${tag}`])).toBe(1);
  });

  it('keeps private notes: any admin reads and adds, only the author deletes, audited by length only', async () => {
    const tenantTrail = () => n('SELECT count(*) AS n FROM audit_logs WHERE account_id=$1', [ids.monthly]);
    const trailBefore = await tenantTrail();
    const text = `Called the owner about renewal ${tag}`;
    const mine = await addNote(ops, ids.monthly, `  ${text}  `);
    expect(mine).toMatchObject({ authorEmail: ops.email, body: text, mine: true });
    const theirs = await addNote(other, ids.monthly, 'Prefers WhatsApp over email');
    expect((await listNotes(ops, ids.monthly)).map((x) => [x.id, x.mine])).toEqual([[theirs.id, false], [mine.id, true]]);
    expect(await listNotes(ops, ids.yearly)).toEqual([]);
    // Only the author deletes.
    expect(await deleteNote(ops, theirs.id)).toBe(false);
    expect(await deleteNote(ops, mine.id)).toBe(true);
    expect(await deleteNote(ops, mine.id)).toBe(false);
    expect((await listNotes(other, ids.monthly)).map((x) => x.id)).toEqual([theirs.id]);
    // Audited without the text, and never in the workspace's own trail.
    const trail = (await owner.query("SELECT action, detail, admin_email FROM platform_audit_log WHERE target_ref=$1 ORDER BY created_at", [mine.id])).rows;
    expect(trail).toEqual([{ action: 'note.added', detail: { length: text.length }, admin_email: ops.email },
      { action: 'note.deleted', detail: { length: text.length }, admin_email: ops.email }]);
    expect(JSON.stringify(trail)).not.toContain('renewal');
    expect(await tenantTrail()).toBe(trailBefore);
    // Limits in SQL as well as in the route.
    await expect(platform.query('SELECT * FROM crm_platform_note_add($1,$2,$3)', [ids.monthly, ops.email, 'x'.repeat(2001)])).rejects.toThrow(/note_required/);
    await expect(platform.query('SELECT * FROM crm_platform_note_add($1,$2,$3)', [ids.monthly, ops.email, '   '])).rejects.toThrow(/note_required/);
    await expect(platform.query('SELECT * FROM crm_platform_note_add($1,$2,$3)', [randomUUID(), ops.email, 'hello'])).rejects.toThrow(/unknown_account/);
    // The table itself is closed to every login role, the platform role included.
    for (const url of [appUrl!, workerUrl!, authUrl!, platformUrl!]) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await expect(client.query('SELECT 1 FROM platform_workspace_notes LIMIT 1')).rejects.toMatchObject({ code: '42501' });
        await expect(client.query('SELECT 1 FROM platform_job_dismissals LIMIT 1')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.end().catch(() => {});
      }
    }
  });

  it('names the workspace on each audit row, and still lists rows of a deleted one', async () => {
    const rows = await platformAuditList({ accountId: ids.trial, limit: 10 });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.accountName).toBe(`Insights ${tag} trial`);
    const gone = randomUUID();
    await owner.query("INSERT INTO platform_audit_log(admin_email,action,target_account_id,target_ref) VALUES($1,'note.added',$2,'x')", [ops.email, gone]);
    expect((await platformAuditList({ accountId: gone, limit: 10 }))).toEqual([expect.objectContaining({ targetAccountId: gone, accountName: null })]);
  });

  it('dismisses a failure without touching the job, hides it by default, refuses an uncertain send, and lets requeue work', async () => {
    const insert = async (lastError: string) => (await owner.query(
      "INSERT INTO jobs(type,tenant_id,payload,dedupe_key,status,attempts,max_attempts,last_error) VALUES('inbound.actions',$1,'{}',$2,'failed',8,8,$3) RETURNING id",
      [ids.monthly, `insights-${randomUUID()}`, lastError])).rows[0].id as string;
    const plain = await insert('Job execution failed; inspect correlated server logs');
    const uncertain = await insert(UNCERTAIN);
    const job = async (id: string) => (await owner.query('SELECT status, attempts, last_error, updated_at FROM jobs WHERE id=$1', [id])).rows[0];
    const snapshot = await job(plain);
    const tenantTrail = () => n("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='job.dismissed'", [ids.monthly]);

    await expect(dismissFailedJob(ops, plain, { reason: 'x' })).rejects.toMatchObject({ code: 'reason_required' });
    await dismissFailedJob(ops, plain, { reason: 'Known Meta outage, nothing to do' });
    await dismissFailedJob(other, plain, { reason: 'Second look, same answer' });
    expect(await job(plain)).toEqual(snapshot);
    expect(await n("SELECT count(*) AS n FROM platform_audit_log WHERE target_ref=$1 AND action='job.dismissed'", [plain])).toBe(1);
    expect(await tenantTrail()).toBe(1);
    expect((await platformFailedJobs(200)).map((j) => j.id)).not.toContain(plain);
    const shown = (await platformFailedJobs(200, true)).find((j) => j.id === plain)!;
    expect(shown.dismissal).toMatchObject({ byEmail: ops.email, reason: 'Known Meta outage, nothing to do' });

    // An uncertain send is reconciled, never waved away; unknown and non-failed jobs are refused too.
    await expect(dismissFailedJob(ops, uncertain, { reason: 'Looks fine to me' })).rejects.toMatchObject({ code: 'needs_reconciliation', status: 409 });
    expect((await platformFailedJobs(200)).find((j) => j.id === uncertain)).toMatchObject({ needsReconciliation: true, dismissal: null });
    await expect(dismissFailedJob(ops, randomUUID(), { reason: 'Looks fine to me' })).rejects.toMatchObject({ status: 404 });

    // Requeue still works on a dismissed job; a fresh failure shows again.
    await requeueFailedJob(ops, plain, { reason: 'Cause fixed, try again' });
    expect((await job(plain)).status).toBe('pending');
    await expect(dismissFailedJob(ops, plain, { reason: 'Looks fine to me' })).rejects.toMatchObject({ code: 'not_failed' });
    await owner.query("UPDATE jobs SET status='failed', attempts=8, last_error='Job execution failed; inspect correlated server logs', updated_at=now() WHERE id=$1", [plain]);
    expect((await platformFailedJobs(200)).find((j) => j.id === plain)).toMatchObject({ dismissal: null });
  });

  it('exports the filtered subscribers as formula-safe CSV and records the export', async () => {
    await owner.query('UPDATE accounts SET name=$1 WHERE id=$2', [`=HYPERLINK("x") Insights ${tag}`, ids.unpriced]);
    const before = await n("SELECT count(*) AS n FROM platform_audit_log WHERE admin_email=$1 AND action='tenants.exported'", [ops.email]);
    const file = await exportTenants(ops, { search: `Insights ${tag}`, state: 'paid', plan: null }, request());
    expect(file.truncated).toBe(false);
    const lines = file.csv.replace(/^﻿/, '').trimEnd().split('\r\n');
    expect(lines[0]).toContain('Owner email');
    expect(file.rows).toBe(lines.length - 1);
    expect(lines.some((l) => l.includes(ids.monthly) && l.includes('Rev high') && l.includes(`${user}@example.invalid`))).toBe(true);
    expect(lines.some((l) => l.includes(ids.trial))).toBe(false);
    expect(file.csv).not.toContain(',=HYPERLINK');
    expect(file.csv).not.toContain('"=HYPERLINK');
    expect(file.csv).toContain(`"'=HYPERLINK(""x"") Insights ${tag}"`);
    expect(await n("SELECT count(*) AS n FROM platform_audit_log WHERE admin_email=$1 AND action='tenants.exported'", [ops.email])).toBe(before + 1);
    const detail = (await owner.query("SELECT detail FROM platform_audit_log WHERE admin_email=$1 AND action='tenants.exported' ORDER BY created_at DESC LIMIT 1",
      [ops.email])).rows[0].detail;
    expect(detail).toEqual({ rows: file.rows, truncated: false, state: 'paid', plan: null, search: true });
    // A few exports per admin per 10 minutes.
    for (let i = 0; i < 4; i++) await exportTenants(ops, { search: `Insights ${tag}`, state: null, plan: null }, request());
    await expect(exportTenants(ops, { search: `Insights ${tag}`, state: null, plan: null }, request())).rejects.toMatchObject({ status: 429 });
  });

  it('counts the demo workspace nowhere in revenue', async () => {
    if (!demoSeeded) return;
    const revenue = (await platform.query('SELECT crm_platform_revenue() AS r', [])).rows[0].r;
    // The demo pays Rev high monthly; it must not be in the XTS total checked above, so remove it and compare.
    await owner.query("UPDATE account_subscriptions SET status='cancelled' WHERE account_id=$1", [ids.demo]);
    expect((await platform.query('SELECT crm_platform_revenue() AS r', [])).rows[0].r.mrr_minor).toEqual(revenue.mrr_minor);
  });

  it('runs every new function for bodhinox_platform only, as pinned security definers', async () => {
    const { rows } = await owner.query<{ fn: string; role: string; allowed: boolean }>(`
      SELECT f AS fn, r AS role, has_function_privilege(r, f, 'EXECUTE') AS allowed
      FROM unnest($1::text[]) f, unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_worker','bodhinox_platform']) r`, [FUNCTIONS]);
    expect(rows).toHaveLength(FUNCTIONS.length * 4);
    for (const row of rows) expect(row.allowed, `${row.role} ${row.fn}`).toBe(row.role === 'bodhinox_platform');
    const defs = await owner.query<{ name: string; definer: boolean; config: string[] | null }>(`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
      WHERE ns.nspname = 'public' AND p.oid = ANY($1::regprocedure[])`, [FUNCTIONS]);
    expect(defs.rows).toHaveLength(FUNCTIONS.length);
    for (const row of defs.rows) expect(row, row.name).toMatchObject({ definer: true, config: ['search_path=public, pg_temp'] });
  });
});
