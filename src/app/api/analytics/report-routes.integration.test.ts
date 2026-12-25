import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const numberA = randomUUID(), numberB = randomUUID(), flowA = randomUUID(), flowB = randomUUID();
const seed = `${Date.now()}`.slice(-8);
const h = vi.hoisted(() => ({ session: null as null | { accountId: string; userId: string; role: string } }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ ...h.session, sessionId: 's', user: { id: h.session!.userId, email: 'x@example.invalid', user_metadata: {} } }),
  assertMutation: async () => {},
}));
// Report downloads need the advanced_reports plan; that gate is covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));

vi.mock('@/lib/analytics/report-storage', async (original) => ({
  ...(await original<typeof import('@/lib/analytics/report-storage')>()), getReportFile: async () => new Uint8Array([0x50, 0x4b]),
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { GET as overview } from './overview/route';
import { GET as flows } from './flows/route';
import { GET as agents } from './agents/route';
import { GET as campaigns } from './campaigns/route';
import { GET as ai } from './ai/route';
import { GET as calls } from './calls/route';
import { POST as requestReport } from './reports/route';
import { GET as download } from './reports/[id]/download/route';

let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const get = async (handler: (r: Request) => Promise<Response>, path: string) => {
  const res = await handler(new Request(`http://x/api/analytics/${path}`));
  return { status: res.status, body: await res.json() };
};

describe.skipIf(!ownerUrl || !appUrl)('analytics report routes on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Reports', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Reports A',$2),($3,'Reports B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES($1,$2,'viewer',true),($3,$4,'owner',false)", [A, userA, B, userB]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name)
      VALUES($1,$2,$3,$4,'secret-a','disconnected','Sales line'),($5,$6,$7,$8,'secret-b','disconnected','Other workspace')`,
    [numberA, A, userA, `91${seed}`, numberB, B, userB, `92${seed}`]);
    await q("INSERT INTO flows(id,account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'Welcome A','keyword','active'),($4,$5,$6,'Welcome B','keyword','active')",
      [flowA, A, userA, flowB, B, userB]);
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('serves a masked viewer every report but AI, with workspace labels and no numbers or tokens', async () => {
    h.session = { accountId: A, userId: userA, role: 'viewer' };
    const o = await get(overview, `overview?preset=30d&number=${numberA}`);
    expect(o.status).toBe(200);
    expect(o.body.numbers).toEqual([{ id: numberA, label: 'Sales line', isDefault: expect.any(Boolean) }]);
    expect(JSON.stringify(o.body)).not.toMatch(new RegExp(`9[12]${seed}|secret`));
    expect(o.body.current.started.total).toBe(0);
    expect(o.body.previousRange.days).toBe(30);

    const f = await get(flows, 'flows?preset=7d');
    expect(f.status).toBe(200);
    expect(f.body.flows).toEqual([{ id: flowA, name: 'Welcome A' }]);
    expect((await get(agents, 'agents?preset=7d')).body.agents.map((a: { userId: string }) => a.userId)).toEqual([userA]);
    expect((await get(campaigns, 'campaigns?preset=7d')).status).toBe(200);
    expect((await get(ai, 'ai?preset=7d')).status).toBe(403);
  });

  it('keeps another workspace out: a foreign number filter matches nothing', async () => {
    h.session = { accountId: A, userId: userA, role: 'viewer' };
    const o = await get(overview, `overview?preset=today&number=${numberB}`);
    expect(o.status).toBe(200);
    expect(o.body.numbers.map((n: { id: string }) => n.id)).toEqual([numberA]);
    h.session = { accountId: B, userId: userB, role: 'owner' };
    expect((await get(ai, 'ai?preset=7d')).status).toBe(200);
    expect((await get(flows, 'flows')).body.flows).toEqual([{ id: flowB, name: 'Welcome B' }]);
  });

  it('downloads an Excel report with its own content type, for this workspace only, and offers it only while on (v3.0-e)', async () => {
    const id = randomUUID();
    await q(`INSERT INTO report_runs(id,account_id,kind,format,requested_by,status,object_key,params)
      VALUES($1::uuid,$2::uuid,'campaign_daily','xlsx',$3,'ready',$2::text || '/reports/' || $1::text || '.xlsx','{"from":"2026-10-01","to":"2026-10-07","timezone":"UTC"}')`, [id, B, userB]);
    const fetchFile = () => download(new Request(`http://x/api/analytics/reports/${id}/download`), { params: Promise.resolve({ id }) });
    const post = async () => (await requestReport(new Request('http://x/api/analytics/reports', { method: 'POST',
      body: JSON.stringify({ kind: 'campaign_daily', preset: '7d', format: 'xlsx' }) }))).status;
    try {
      h.session = { accountId: B, userId: userB, role: 'owner' };
      const res = await fetchFile();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(res.headers.get('content-disposition')).toContain('campaign_daily_2026-10-01_2026-10-07.xlsx');
      const audits = await q("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='analytics.report_downloaded' AND resource_id=$2", [B, id]);
      expect(audits.rows[0].n).toBe(1);
      vi.stubEnv('REPORT_XLSX_ENABLED', '');
      expect(await post()).toBe(400);
      vi.stubEnv('REPORT_XLSX_ENABLED', 'true');
      expect(await post()).toBe(202);
      h.session = { accountId: A, userId: userA, role: 'owner' };
      expect((await fetchFile()).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      await q('DELETE FROM report_runs WHERE account_id=$1', [B]);
    }
  });

  describe('call reports (v2.0-f)', () => {
    const post = async (kind: string) => (await requestReport(new Request('http://x/api/analytics/reports', {
      method: 'POST', body: JSON.stringify({ kind, preset: '7d' }) }))).status;

    it('accepts call_summary in report_runs and report_schedules and still rejects an unknown kind', async () => {
      await q("INSERT INTO report_runs(account_id,kind,requested_by) VALUES($1,'call_summary',$2)", [B, userB]);
      await q(`INSERT INTO report_schedules(account_id,kind,cadence,hour_local,recipients,created_by,next_run_at)
        VALUES($1,'call_summary','weekly',8,ARRAY[$2]::uuid[],$2,now() + interval '1 day')`, [B, userB]);
      await expect(q("INSERT INTO report_runs(account_id,kind,requested_by) VALUES($1,'call_log',$2)", [B, userB])).rejects.toThrow(/report_runs_kind_check/);
      await expect(q(`INSERT INTO report_schedules(account_id,kind,cadence,hour_local,recipients,created_by,next_run_at)
        VALUES($1,'call_log','weekly',8,ARRAY[$2]::uuid[],$2,now())`, [B, userB])).rejects.toThrow(/report_schedules_kind_check/);
      const valid = await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('report_runs_kind_check','report_schedules_kind_check') ORDER BY conname`);
      expect(valid.rows).toEqual([{ conname: 'report_runs_kind_check', convalidated: true }, { conname: 'report_schedules_kind_check', convalidated: true }]);
      await q("DELETE FROM report_runs WHERE account_id=$1", [B]);
    });

    it('refuses a call_summary request while the switch is off, queues it while on, and refuses non-admins', async () => {
      h.session = { accountId: B, userId: userB, role: 'owner' };
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      expect(await post('call_summary')).toBe(400);
      expect((await q("SELECT count(*)::int AS n FROM report_runs WHERE account_id=$1 AND kind='call_summary'", [B])).rows[0].n).toBe(0);
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      expect(await post('call_summary')).toBe(202);
      expect((await q("SELECT count(*)::int AS n FROM report_runs WHERE account_id=$1 AND kind='call_summary'", [B])).rows[0].n).toBe(1);
      h.session = { accountId: A, userId: userA, role: 'viewer' };
      expect(await post('call_summary')).toBe(403);
      vi.unstubAllEnvs();
    });

    it('takes a ticket_summary run and schedule, and refuses the request while the switch is off (v2.2-e)', async () => {
      h.session = { accountId: B, userId: userB, role: 'owner' };
      vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
      expect(await post('ticket_summary')).toBe(400);
      vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
      expect(await post('ticket_summary')).toBe(202);
      await q(`INSERT INTO report_schedules(account_id,kind,cadence,hour_local,recipients,created_by,next_run_at)
        VALUES($1,'ticket_summary','weekly',8,ARRAY[$2]::uuid[],$2,now() + interval '1 day')`, [B, userB]);
      vi.unstubAllEnvs();
    });

    it('serves the Calls page to a viewer only while the switch is on', async () => {
      h.session = { accountId: A, userId: userA, role: 'viewer' };
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      expect((await get(calls, 'calls?preset=7d')).status).toBe(404);
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      const r = await get(calls, `calls?preset=7d&number=${numberA}`);
      expect(r.status).toBe(200);
      expect(r.body.calls.totals).toMatchObject({ incoming: 0, answerRate: null });
      expect(r.body.previousRange.days).toBe(7);
      vi.unstubAllEnvs();
    });
  });
});
