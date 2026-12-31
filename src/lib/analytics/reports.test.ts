import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { sql: string; values: unknown[] };
const h = vi.hoisted(() => ({
  calls: [] as { sql: string; values: unknown[] }[],
  respond: (() => []) as (sql: string, values: unknown[]) => unknown,
  puts: [] as { key: string; bytes: Uint8Array }[],
  deletes: [] as string[],
  putFails: false,
  sent: [] as unknown[],
  keys: [] as string[],
}));

function render(args: unknown[]): Call {
  const [first, ...rest] = args as [unknown, ...unknown[]];
  if (Array.isArray(first) && 'raw' in (first as object)) return { sql: (first as string[]).join('?'), values: rest };
  const sql = first as { sql: string; values: unknown[] };
  return { sql: sql.sql, values: sql.values };
}
const tx = {
  $queryRaw: async (...args: unknown[]) => { const c = render(args); h.calls.push(c); return h.respond(c.sql, c.values); },
  $executeRaw: async (...args: unknown[]) => { const c = render(args); h.calls.push(c); const r = h.respond(c.sql, c.values); return typeof r === 'number' ? r : 1; },
};

vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, op: (t: typeof tx) => unknown) => op(tx) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => tx, getPrisma: () => tx }));
vi.mock('./report-storage', () => ({
  reportObjectKey: (a: string, r: string, f = 'csv') => `${a}/reports/${r}.${f}`,
  putReportFile: async (_a: string, key: string, bytes: Uint8Array) => {
    if (h.putFails) throw new Error('s3 down');
    h.puts.push({ key, bytes });
  },
  deleteReportFile: async (_a: string, key: string) => { h.deletes.push(key); },
}));
vi.mock('@/lib/jobs/dispatch', () => ({
  UncertainDispatchError: class extends Error {},
  dispatchOnce: async (_a: string, key: string, send: () => Promise<unknown>) => { h.keys.push(key); return send(); },
}));
vi.mock('@/lib/auth/email', () => ({
  authEmailTransport: () => ({ sendMail: async (m: unknown) => { h.sent.push(m); }, close: () => {} }),
}));

import { parseRange } from './range';
import { XLSX_MAX_ROWS } from '@/lib/reports/xlsx';
import { PDF_MAX_ROWS } from './report-pdf';
import {
  buildReport, handleReportJob, isReportKind, KIND_MIN_ROLE, listReports, openReportDownload, MAX_REPORT_ROWS, rate, REPORT_KINDS, ReportError, RUN_KINDS,
  renderReport, reportFilename, reportTable, requestReport, runReportSweep, toCsv,
} from './reports';
import { kindAvailable, requestableKinds, shareRolesFor } from './report-kinds';

const A = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';
const range = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

beforeEach(() => {
  h.calls = [];
  h.respond = () => [];
  h.puts = [];
  h.deletes = [];
  h.putFails = false;
  h.sent = [];
  h.keys = [];
  delete process.env.SMTP_URL;
  delete process.env.AUTH_EMAIL_FROM;
  delete process.env.APP_URL;
  vi.unstubAllEnvs();
});

describe('CSV', () => {
  it('starts with a BOM, quotes every cell, uses CRLF and neutralises formulas (a plain +digits number is left as is)', () => {
    const text = decode(toCsv([{ header: 'name', value: (r: { v: unknown }) => r.v }],
      [{ v: '=HYPERLINK("x")' }, { v: '+1+1' }, { v: '+919876543210' }, { v: '-2' }, { v: '@a' }, { v: 'Café "A"' }, { v: null }, { v: 7 }]));
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split('\r\n')).toEqual([
      '"name"', `"'=HYPERLINK(""x"")"`, `"'+1+1"`, '"+919876543210"', `"'-2"`, `"'@a"`, '"Café ""A"""', '""', '"7"', '',
    ]);
  });

  it('formats rates with one decimal and leaves an empty base blank', () => {
    expect(rate(1, 3)).toBe('33.3');
    expect(rate(2, 2)).toBe('100.0');
    expect(rate(1, 0)).toBe('');
  });

  it('names files from the kind and validated days only', () => {
    expect(reportFilename('campaign_daily', { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' })).toBe('campaign_daily_2026-10-01_2026-10-07.csv');
    expect(reportFilename('agent_performance', { from: '"; rm', to: '2026-10-07', timezone: 'UTC' })).toBe('agent_performance_range_2026-10-07.csv');
    expect(REPORT_KINDS.every(isReportKind)).toBe(true);
    expect(isReportKind('messages')).toBe(false);
  });
});

const BOUNDED_KINDS = ['product_summary', 'service_summary', 'commerce_daily', 'ads_summary'];

describe('report queries', () => {
  it.each(REPORT_KINDS.filter((k) => !BOUNDED_KINDS.includes(k)))('%s is scoped to the workspace and range, capped, and reads no message content', async (kind) => {
    await buildReport(tx as never, A, kind, range);
    const sql = h.calls.map((c) => c.sql).join('\n');
    const values = h.calls.flatMap((c) => c.values);
    expect(values).toContain(A);
    expect(values).toContain(range.from.toISOString());
    expect(values).toContain(range.to.toISOString());
    if (kind !== 'member_campaigns') expect(values).toContain('Asia/Kolkata');
    expect(values).toContain(MAX_REPORT_ROWS + 1);
    expect(sql).toMatch(/account_id=\?::uuid/);
    expect(sql).not.toMatch(/content_text|\.phone|contacts\.name|media_url|caption/);
  });

  it.each(BOUNDED_KINDS)('%s is scoped to the workspace, reads no customer data and is naturally bounded', async (kind) => {
    await buildReport(tx as never, A, kind as never, range);
    const sql = h.calls.map((c) => c.sql).join('\n');
    const values = h.calls.flatMap((c) => c.values);
    expect(values).toContain(A);
    if (kind === 'service_summary') expect(values).toEqual(expect.arrayContaining([range.startDay, range.endDay]));
    else expect(values).toEqual(expect.arrayContaining([range.from.toISOString(), range.to.toISOString()]));
    expect(sql).toMatch(/account_id=\?::uuid/);
    expect(sql).not.toMatch(/content_text|\.phone|contacts\.name|customer_name|media_url|caption/);
    if (kind === 'product_summary') expect(sql).toMatch(/LIMIT \?/);
  });

  it('renders products, services and daily collections in major units with English headers', async () => {
    h.respond = () => [{ key: 'SKU-1', name: 'Ashwagandha', currency: 'INR', orders: 2, units: 3, gross: BigInt(150000), discounts: BigInt(10000),
      refunds: BigInt(0), net: BigInt(140000) }];
    let lines = decode((await buildReport(tx as never, A, 'product_summary', range)).bytes).slice(1).split('\r\n');
    expect(lines[0]).toBe('"product_key","product","currency","orders","units","gross","discounts","refunds","net"');
    expect(lines[1]).toBe('"SKU-1","Ashwagandha","INR","2","3","1500.00","100.00","0.00","1400.00"');

    h.respond = (sql) => (sql.includes("payment_status='paid'")
      ? [{ service_id: 's1', service_name: 'Chiropractic', currency: 'USD', paid_bookings: 1, revenue_minor: BigInt(1000) },
        { service_id: 's1', service_name: 'Chiropractic', currency: 'INR', paid_bookings: 2, revenue_minor: BigInt(150000) },
        { service_id: 's2', service_name: 'Massage', currency: 'INR', paid_bookings: 1, revenue_minor: BigInt(50000) }]
      : [
        { service_id: 's1', service_name: 'Chiropractic', day: '2026-10-02', booked: 2, confirmed: 2, cancelled: 0, completed: 1, no_show: 1 },
        { service_id: 's1', service_name: 'Chiropractic', day: '2026-10-03', booked: 1, confirmed: 1, cancelled: 1, completed: 2, no_show: 0 },
      ]);
    lines = decode((await buildReport(tx as never, A, 'service_summary', range)).bytes).slice(1).split('\r\n');
    expect(lines[0]).toBe('"service_id","service","booked","confirmed","cancelled","completed","no_show","no_show_rate_pct","show_rate_pct","paid_bookings","revenue"');
    expect(lines[1]).toBe('"s1","Chiropractic","3","3","1","3","1","25.0","75.0","3","1500.00 INR; 10.00 USD"');
    // A service with paid bookings but no events in the range still reports its revenue.
    expect(lines[2]).toBe('"s2","Massage","0","0","0","0","0","","","1","500.00 INR"');

    h.respond = (sql) => (sql.includes('ledger') ? [{ day: '2026-10-02', currency: 'INR', collected: BigInt(50000), refunds: BigInt(2000) }] : []);
    lines = decode((await buildReport(tx as never, A, 'commerce_daily', range)).bytes).slice(1).split('\r\n');
    expect(lines[0]).toBe('"day (Asia/Kolkata)","currency","collected","refunds","net_collected"');
    expect(lines[1]).toBe('"2026-10-02","INR","500.00","20.00","480.00"');
  });

  it('writes amounts and rates as numbers in Excel, a negative one too, and ids as text', async () => {
    h.respond = () => [{ key: '0042', name: 'Ashwagandha', currency: 'INR', orders: 2, units: 3, gross: BigInt(150000), discounts: BigInt(0),
      refunds: BigInt(151200), net: BigInt(-1200) }];
    const file = await buildReport(tx as never, A, 'product_summary', range, 'xlsx');
    const zip = await JSZip.loadAsync(file.bytes);
    const parts = Object.values(zip.files).filter((f) => /worksheets\/sheet[^/]*\.xml$|sharedStrings\.xml$/.test(f.name));
    const xml = (await Promise.all(parts.map((f) => f.async('string')))).join('');
    for (const value of ['1500', '1512', '-12']) expect(xml).toContain(`<v>${value}</v>`);
    expect(xml).toContain('>0042<');
    expect(xml).not.toMatch(/-12\.00/);
  });

  it('renders a PDF of the same table, capped at PDF_MAX_ROWS', async () => {
    const row = { campaignId: R, campaign: 'Diwali', template: 'promo', status: 'sent', createdBy: 'Olu', createdAt: '2026-10-03 11:30',
      scheduledAt: null, recipients: 4, sent: 3, delivered: 2, read: 1, replied: 1, answerable: 2, clicked: 0, failed: 1 };
    h.respond = () => Array.from({ length: PDF_MAX_ROWS + 1 }, () => row);
    const built = await buildReport(tx as never, A, 'campaign_summary', range, 'pdf');
    expect(new TextDecoder().decode(built.bytes.slice(0, 5))).toBe('%PDF-');
    expect(built).toMatchObject({ rowCount: PDF_MAX_ROWS, truncated: true });
  }, 60_000); // 2,000 rows with embedded, subset fonts

  it('marks a report truncated past the row cap and keeps exactly the cap', async () => {
    const row = { day: '2026-10-01', userId: U, name: 'Xia', role: 'agent', conversationsHandled: 1, repliesSent: 2,
      firstResponses: 1, medianFirstResponseSeconds: 60, resolved: 0 };
    h.respond = () => Array.from({ length: MAX_REPORT_ROWS + 1 }, () => row);
    const built = await buildReport(tx as never, A, 'agent_performance', range);
    expect(built).toMatchObject({ rowCount: MAX_REPORT_ROWS, truncated: true });
    expect(decode(built.bytes).split('\r\n')).toHaveLength(MAX_REPORT_ROWS + 2);
  });

  it('renders the campaign summary with rates and local times', async () => {
    h.respond = () => [{ campaignId: R, campaign: 'Diwali', template: 'promo', status: 'sent', createdBy: 'Olu',
      createdAt: '2026-10-03 11:30', scheduledAt: null, recipients: 4, sent: 3, delivered: 2, read: 1, replied: 1, answerable: 2, clicked: 0, failed: 1 }];
    const built = await buildReport(tx as never, A, 'campaign_summary', range);
    const [header, line] = decode(built.bytes).slice(1).split('\r\n');
    expect(header).toContain('"created_at (Asia/Kolkata)"');
    expect(line).toBe(`"${R}","Diwali","promo","sent","Olu","2026-10-03 11:30","","4","3","2","1","1","0","1","66.7","50.0","50.0","0.0"`);
  });
});

describe('requests', () => {
  it('refuses agents and unknown kinds before touching the database', async () => {
    await expect(requestReport({ accountId: A, userId: U, role: 'agent' }, { kind: 'campaign_daily', range: {} }))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(requestReport({ accountId: A, userId: U, role: 'admin' }, { kind: 'messages', range: {} }))
      .rejects.toBeInstanceOf(ReportError);
    await expect(listReports({ accountId: A, userId: U, role: 'viewer' })).rejects.toBeInstanceOf(ReportError);
    expect(h.calls).toEqual([]);
  });

  it('writes the row, its job and an audit entry in one transaction, and caps pending reports', async () => {
    const created = new Date('2026-11-03T05:00:00Z');
    h.respond = (sql) => {
      if (sql.includes('workspace_inbox_settings')) return [{ timezone: 'UTC' }];
      if (sql.includes("status IN ('queued','running')")) return [{ n: 0 }];
      if (sql.includes('INSERT INTO report_runs')) return [{ id: R }];
      if (sql.includes('FROM report_runs r')) return [{ id: R, kind: 'campaign_daily', status: 'queued', params: { from: '2026-10-28', to: '2026-11-03', timezone: 'UTC' },
        requested_by: U, requester_name: 'Olu', email_requested: true, row_count: null, truncated: false, byte_size: null, error: null,
        created_at: created, finished_at: null, expires_at: created }];
      return [];
    };
    const run = await requestReport({ accountId: A, userId: U, role: 'owner' }, { kind: 'campaign_daily', range: { preset: '7d' }, email: true });
    expect(run).toMatchObject({ id: R, status: 'queued', requestedBy: { userId: U, name: 'Olu' } });
    const job = h.calls.find((c) => c.sql.includes('INSERT INTO jobs'))!;
    expect(job.values).toEqual(expect.arrayContaining(['analytics.report', A, JSON.stringify({ reportId: R }), `analytics-report:${R}`]));
    const audit = h.calls.find((c) => c.sql.includes('INSERT INTO audit_logs'))!;
    expect(audit.values).toContain('analytics.report_requested');

    h.calls = [];
    h.respond = (sql) => (sql.includes('workspace_inbox_settings') ? [] : sql.includes("status IN ('queued','running')") ? [{ n: 5 }] : []);
    await expect(requestReport({ accountId: A, userId: U, role: 'owner' }, { kind: 'campaign_daily', range: {} }))
      .rejects.toMatchObject({ code: 'too_many_pending', status: 429 });
    expect(h.calls.some((c) => c.sql.includes('INSERT'))).toBe(false);
  });
});

describe('worker job', () => {
  const claim = (extra: Record<string, unknown> = {}) => (sql: string) => {
    if (sql.includes("SET status='running'")) return [{ kind: 'member_campaigns', params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' },
      email_requested: false, requested_by: U, ...extra }];
    return [];
  };

  it('builds, stores privately and marks the report ready', async () => {
    h.respond = claim();
    await handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 1, maxAttempts: 3 });
    expect(h.puts.map((p) => p.key)).toEqual([`${A}/reports/${R}.csv`]);
    const ready = h.calls.find((c) => c.sql.includes("SET status='ready'"))!;
    expect(ready.values).toEqual(expect.arrayContaining([`${A}/reports/${R}.csv`, 0, false, A, R]));
  });

  it('does nothing for a report that is no longer queued', async () => {
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.puts).toEqual([]);
    await expect(handleReportJob(A, 'analytics.report', { reportId: 'nope' })).rejects.toThrow('Invalid report job');
  });

  it('retries a failed build and marks it failed only on the last attempt', async () => {
    h.respond = claim();
    h.putFails = true;
    await expect(handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 1, maxAttempts: 3 })).rejects.toThrow();
    expect(h.calls.some((c) => c.sql.includes("SET status='failed'"))).toBe(false);
    await expect(handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 3, maxAttempts: 3 })).rejects.toThrow();
    expect(h.calls.find((c) => c.sql.includes("SET status='failed'"))!.values).toContain('build_failed');
  });

  it('emails an admin requester a sign-in link when SMTP is configured, and skips others', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim({ email_requested: true });
    h.respond = (sql) => (sql.includes('FROM account_memberships m') ? [{ email: 'olu@example.test', role: 'admin' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.sent).toHaveLength(1);
    const mail = h.sent[0] as { to: string; text: string };
    expect(mail.to).toBe('olu@example.test');
    expect(mail.text).toContain(`https://app.bodhinox.test/api/analytics/reports/${R}/download`);

    h.sent = [];
    h.respond = (sql) => (sql.includes('FROM account_memberships m') ? [{ email: 'olu@example.test', role: 'agent' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.sent).toEqual([]);
  });

  it('writes the ready email in the recipient’s language, else the workspace’s', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim({ email_requested: true });
    h.respond = (sql) => (sql.includes('FROM account_memberships m')
      ? [{ email: 'olu@example.test', role: 'admin', language: 'es', workspace_language: 'pt' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect((h.sent[0] as { subject: string }).subject).toMatch(/^Tu informe está listo/);

    h.sent = [];
    h.respond = (sql) => (sql.includes('FROM account_memberships m')
      ? [{ email: 'olu@example.test', role: 'admin', language: null, workspace_language: 'pt' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect((h.sent[0] as { subject: string }).subject).toMatch(/^Seu relatório está pronto/);
  });

  it('deletes the uploaded file and sends no email when the row left running before the ready update', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim({ email_requested: true });
    let status = 'failed';
    h.respond = (sql) => {
      if (sql.includes("SET status='ready'")) return 0;
      if (sql.includes('SELECT status FROM report_runs')) return [{ status }];
      if (sql.includes('FROM account_memberships m')) return [{ email: 'olu@example.test', role: 'admin' }];
      return base(sql);
    };
    await handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 1, maxAttempts: 3 });
    expect(h.deletes).toEqual([`${A}/reports/${R}.csv`]);
    expect(h.sent).toEqual([]);
    // A concurrent run already made the same file ready: keep it.
    h.deletes = [];
    status = 'ready';
    await handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 1, maxAttempts: 3 });
    expect(h.deletes).toEqual([]);
  });

  it('swallows a failed requester lookup for the ready email instead of failing the job', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim({ email_requested: true });
    h.respond = (sql) => {
      if (sql.includes('FROM account_memberships m')) throw new Error('pool timeout');
      return base(sql);
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handleReportJob(A, 'analytics.report', { reportId: R })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('[reports] ready email failed', { kind: 'member_campaigns' });
    expect(JSON.stringify(log.mock.calls)).not.toContain('pool timeout');
    log.mockRestore();
  });

  it('sweep fails stuck requests, deletes expired files and marks rows expired', async () => {
    h.respond = (sql) => (sql.includes('SELECT id::text AS id, object_key')
      ? [{ id: R, object_key: `${A}/reports/${R}.csv` }, { id: U, object_key: null }] : []);
    const result = await runReportSweep(A);
    // A row without object_key still has its file deleted by the deterministic key.
    expect(h.deletes).toEqual([`${A}/reports/${R}.csv`, `${A}/reports/${U}.csv`]);
    expect(result).toEqual({ failed: 1, expired: 2 });
    expect(h.calls.find((c) => c.sql.includes("error='timed_out'"))).toBeDefined();
    await expect(handleReportJob(A, 'analytics.other', {})).rejects.toThrow('Unsupported');
  });
});

describe('Phase 12: formats, scheduled delivery and share bounds', () => {
  const claim = (extra: Record<string, unknown> = {}) => (sql: string) => {
    if (sql.includes("SET status='running'")) return [{ kind: 'member_campaigns', params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' },
      email_requested: true, requested_by: U, schedule_id: null, format: 'csv', ...extra }];
    return [];
  };
  const S = '44444444-4444-4444-8444-444444444444';
  const V = '55555555-5555-4555-8555-555555555555';

  it('refuses an unknown format before touching the database and records the chosen one', async () => {
    await expect(requestReport({ accountId: A, userId: U, role: 'owner' }, { kind: 'campaign_daily', range: {}, format: 'xlsx' }))
      .rejects.toMatchObject({ code: 'invalid_format', status: 400 });
    expect(h.calls).toEqual([]);
    h.respond = (sql) => (sql.includes("status IN ('queued','running')") ? [{ n: 0 }] : sql.includes('INSERT INTO report_runs') ? [{ id: R }]
      : sql.includes('FROM report_runs r') ? [{ id: R, kind: 'campaign_daily', format: 'pdf', schedule_id: null, status: 'queued',
        params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' }, requested_by: U, requester_name: null, email_requested: false,
        row_count: null, truncated: false, byte_size: null, error: null, created_at: new Date(), finished_at: null, expires_at: new Date() }] : []);
    const run = await requestReport({ accountId: A, userId: U, role: 'owner' }, { kind: 'campaign_daily', range: {}, format: 'pdf' });
    expect(run).toMatchObject({ format: 'pdf', scheduled: false });
    expect(h.calls.find((c) => c.sql.includes('INSERT INTO report_runs'))!.values).toContain('pdf');
  });

  it('names PDF files .pdf and stores them under a .pdf key', async () => {
    expect(reportFilename('commerce_daily', { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' }, 'pdf'))
      .toBe('commerce_daily_2026-10-01_2026-10-07.pdf');
    h.respond = claim({ format: 'pdf', email_requested: false });
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.puts.map((p) => p.key)).toEqual([`${A}/reports/${R}.pdf`]);
    expect(new TextDecoder().decode(h.puts[0].bytes.slice(0, 5))).toBe('%PDF-');
  });

  it('emails each current admin recipient of a scheduled run once, and audits the skipped ones by id only', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim({ schedule_id: S });
    h.respond = (sql, values) => {
      if (sql.includes('FROM report_schedules')) return [{ recipients: [U, V] }];
      if (sql.includes('FROM account_memberships m'))
        return values.includes(U) ? [{ email: 'olu@example.test', role: 'admin' }] : [{ email: 'vee@example.test', role: 'viewer' }];
      return base(sql);
    };
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.sent).toHaveLength(1);
    expect((h.sent[0] as { to: string }).to).toBe('olu@example.test');
    expect(h.keys).toEqual([`report-email:${R}:${U}`]);
    const skipped = h.calls.find((c) => c.sql.includes('analytics.report_delivery_skipped'))!;
    expect(skipped.values).toEqual(expect.arrayContaining([A, R, JSON.stringify({ recipient: V })]));
    expect(JSON.stringify(skipped.values)).not.toContain('vee@example.test');
  });

  it('emails nobody for a scheduled run whose schedule was deleted while it was in flight', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    // The foreign key set schedule_id NULL; the run still asks for email.
    const base = claim({ schedule_id: null });
    h.respond = (sql) => (sql.includes('FROM account_memberships m') ? [{ email: 'olu@example.test', role: 'owner' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R, scheduled: true });
    expect(h.sent).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(h.puts).toHaveLength(1);
  });

  it('keeps the requester email key for unscheduled runs', async () => {
    Object.assign(process.env, { SMTP_URL: 'smtp://x', AUTH_EMAIL_FROM: 'reports@bodhinox.test', APP_URL: 'https://app.bodhinox.test' });
    const base = claim();
    h.respond = (sql) => (sql.includes('FROM account_memberships m') ? [{ email: 'olu@example.test', role: 'owner' }] : base(sql));
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.keys).toEqual([`report-email:${R}`]);
    expect(h.calls.some((c) => c.sql.includes('FROM report_schedules'))).toBe(false);
  });

  it('bounds sharing by the live minimum role of each kind', () => {
    expect(KIND_MIN_ROLE.campaign_summary).toBe('viewer');
    expect(KIND_MIN_ROLE.service_summary).toBe('viewer');
    expect(KIND_MIN_ROLE.product_summary).toBe('agent');
    expect(KIND_MIN_ROLE.commerce_daily).toBe('agent');
    expect(KIND_MIN_ROLE.saved_report).toBe('viewer');
    expect(Object.keys(KIND_MIN_ROLE).sort()).toEqual([...RUN_KINDS].sort());
  });
});

describe('call_summary behind WHATSAPP_CALLING_ENABLED (v2.0-f)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const admin = { accountId: A, userId: U, role: 'owner' as const };
  const queued = (sql: string) => {
    if (sql.includes('workspace_inbox_settings')) return [{ timezone: 'UTC' }];
    if (sql.includes("status IN ('queued','running')")) return [{ n: 0 }];
    if (sql.includes('INSERT INTO report_runs')) return [{ id: R }];
    if (sql.includes('FROM report_runs r')) return [{ id: R, kind: 'call_summary', status: 'queued', params: { from: '2026-10-28', to: '2026-11-03', timezone: 'UTC' },
      requested_by: U, requester_name: 'Olu', email_requested: false, row_count: null, truncated: false, byte_size: null, error: null,
      created_at: new Date(), finished_at: null, expires_at: new Date() }];
    return [];
  };

  it('is available and offered only while calling is on', () => {
    expect(kindAvailable('call_summary', false)).toBe(false);
    expect(kindAvailable('call_summary', true)).toBe(true);
    expect(kindAvailable('campaign_daily', false)).toBe(true);
    expect(requestableKinds(false, true)).toEqual(REPORT_KINDS.filter((k) => k !== 'call_summary'));
    expect(requestableKinds(true, true)).toEqual([...REPORT_KINDS]);
    // The file holds every number, so it is never shared below admin (number-limited members are agents or viewers).
    expect(KIND_MIN_ROLE.call_summary).toBe('admin');
    expect(shareRolesFor('call_summary')).toEqual(['admin']);
  });

  it('refuses a request as invalid_kind while off, before touching the database, and queues it while on', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    await expect(requestReport(admin, { kind: 'call_summary', range: { preset: '7d' } })).rejects.toMatchObject({ code: 'invalid_kind', status: 400 });
    expect(h.calls).toEqual([]);

    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    h.respond = queued;
    expect(await requestReport(admin, { kind: 'call_summary', range: { preset: '7d' } })).toMatchObject({ id: R, status: 'queued' });
    expect(h.calls.find((c) => c.sql.includes('INSERT INTO report_runs'))!.values).toContain('call_summary');
    expect(h.calls.find((c) => c.sql.includes('INSERT INTO jobs'))!.values).toContain('analytics.report');
  });

  it('serves a built call summary only while calling is on', async () => {
    h.respond = (sql) => (sql.includes('FROM report_runs') ? [{ kind: 'call_summary', format: 'csv', status: 'ready',
      params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' }, object_key: `${A}/reports/${R}.csv`, row_count: 3, live: true }] : []);
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    expect(await openReportDownload(admin, R)).toMatchObject({ objectKey: `${A}/reports/${R}.csv`, format: 'csv' });
    h.calls = [];
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    await expect(openReportDownload(admin, R)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(h.calls.some((c) => c.sql.includes('audit_logs'))).toBe(false);
  });

  it('fails a queued call_summary run as invalid_request while off instead of building it', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    h.respond = (sql) => (sql.includes("SET status='running'")
      ? [{ kind: 'call_summary', params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' }, email_requested: false, requested_by: U }] : []);
    await handleReportJob(A, 'analytics.report', { reportId: R }, { attempts: 1, maxAttempts: 3 });
    expect(h.calls.find((c) => c.sql.includes("SET status='failed'"))!.values).toContain('invalid_request');
    expect(h.calls.some((c) => c.sql.includes('whatsapp_calls'))).toBe(false);
    expect(h.puts).toEqual([]);
  });

  it('renders the call summary columns, a CSV row with the answer rate, a PDF with the translated title and a file name', async () => {
    h.respond = () => [{ day: '2026-10-02', numberId: R, number: 'Front desk', incoming: 4, answered: 2, missed: 1, rejected: 1, outgoing: 3,
      outgoingAnswered: 2, talkSeconds: 600, avgTalkSeconds: 150, avgRingSeconds: 8, missedReturned: 1 }];
    const table = await reportTable(tx as never, A, 'call_summary', range);
    expect(table.columns.map((c) => c.header)).toEqual(['day (Asia/Kolkata)', 'number_id', 'number', 'incoming', 'answered', 'missed', 'rejected',
      'answer_rate_pct', 'outgoing', 'outgoing_answered', 'talk_seconds', 'avg_talk_seconds', 'avg_ring_seconds', 'missed_returned_within_1h']);
    const [, line] = decode((await buildReport(tx as never, A, 'call_summary', range)).bytes).slice(1).split('\r\n');
    expect(line).toBe(`"2026-10-02","${R}","Front desk","4","2","1","1","50.0","3","2","600","150","8","1"`);
    const pdf = await renderReport(table, 'pdf', { kind: 'call_summary', params: { from: '2026-10-01', to: '2026-10-07', timezone: 'Asia/Kolkata' } });
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe('%PDF-');
    expect(pdf.rowCount).toBe(1);
    const { PDFDocument } = await import('pdf-lib');
    expect((await PDFDocument.load(pdf.bytes)).getTitle()).toBe('WhatsApp calls by day');
    expect(reportFilename('call_summary', { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' }, 'pdf')).toBe('call_summary_2026-10-01_2026-10-07.pdf');
  }, 60_000);
});

describe('ticket_summary behind CUSTOMER_TICKETS_ENABLED (v2.2-e)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const admin = { accountId: A, userId: U, role: 'owner' as const };

  it('is refused like an unknown kind while off, before touching the database', async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    await expect(requestReport(admin, { kind: 'ticket_summary', range: { preset: '7d' } })).rejects.toMatchObject({ code: 'invalid_kind', status: 400 });
    expect(h.calls).toEqual([]);
  });

  it('renders one line per day; a day without a solved ticket has no time to solve', async () => {
    h.respond = () => [
      { day: '2026-10-02', opened: 4, solved: 2, becameOverdue: 1, avgHoursToSolve: 5.5 },
      { day: '2026-10-03', opened: 0, solved: 0, becameOverdue: 0, avgHoursToSolve: null },
    ];
    const table = await reportTable(tx as never, A, 'ticket_summary', range);
    expect(table.columns.map((c) => c.header)).toEqual(['day (Asia/Kolkata)', 'opened', 'solved', 'became_overdue', 'avg_hours_to_solve']);
    const lines = decode((await buildReport(tx as never, A, 'ticket_summary', range)).bytes).slice(1).split('\r\n');
    expect(lines.slice(1, 3)).toEqual(['"2026-10-02","4","2","1","5.5"', '"2026-10-03","0","0","0",""']);
  });
});

describe('Excel files and business hours (v3.0-e)', () => {
  const agentRow = { day: '2026-10-01', userId: U, name: '=Xia', role: 'agent', conversationsHandled: 1, repliesSent: 2,
    firstResponses: 1, medianFirstResponseSeconds: 60, medianFirstResponseOpenSeconds: 20, resolved: 0 };
  const header = async () => decode((await buildReport(tx as never, A, 'agent_performance', range)).bytes).slice(1).split('\r\n');

  it('adds the business-hours column to the agent report only while it is on', async () => {
    h.respond = () => [agentRow];
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', '');
    const off = await header();
    expect(off[0]).not.toContain('business');
    expect(h.calls.map((c) => c.sql).join()).not.toContain('first_reply_open_times');
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', 'true');
    const on = await header();
    expect(on[0]).toBe(`${off[0]},"median_first_response_business_seconds"`);
    expect(on[1]).toBe(`${off[1]},"20"`);
  });

  it('builds the same table as an .xlsx file, without formulas', async () => {
    h.respond = () => [agentRow];
    const built = await buildReport(tx as never, A, 'agent_performance', range, 'xlsx');
    expect(built).toMatchObject({ rowCount: 1, truncated: false });
    const zip = await JSZip.loadAsync(built.bytes);
    const xml = (await Promise.all(Object.keys(zip.files).filter((f) => /sheet\d*\.xml$|sharedStrings/.test(f)).map((f) => zip.file(f)!.async('string')))).join();
    expect(xml).toContain('median_first_response_seconds');
    expect(xml).not.toMatch(/<f[ >]/);
  });

  it('cuts an Excel file at XLSX_MAX_ROWS and says so', async () => {
    h.respond = () => Array.from({ length: XLSX_MAX_ROWS + 1 }, () => agentRow);
    const built = await buildReport(tx as never, A, 'agent_performance', range, 'xlsx');
    expect(built).toMatchObject({ rowCount: XLSX_MAX_ROWS, truncated: true });
  }, 60_000);

  it('queues Excel only while on, and fails a queued Excel run instead of building it while off', async () => {
    const actor = { accountId: A, userId: U, role: 'owner' as const };
    vi.stubEnv('REPORT_XLSX_ENABLED', '');
    await expect(requestReport(actor, { kind: 'campaign_daily', range: {}, format: 'xlsx' })).rejects.toMatchObject({ code: 'invalid_format', status: 400 });
    expect(h.calls).toEqual([]);
    h.respond = (sql) => (sql.includes("SET status='running'") ? [{ kind: 'member_campaigns', format: 'xlsx', schedule_id: null, email_requested: false,
      requested_by: U, params: { from: '2026-10-01', to: '2026-10-07', timezone: 'UTC' } }] : []);
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.puts).toEqual([]);
    expect(h.calls.some((c) => c.sql.includes("status='failed'") && c.values.includes('format_unavailable'))).toBe(true);
    vi.stubEnv('REPORT_XLSX_ENABLED', 'true');
    await handleReportJob(A, 'analytics.report', { reportId: R });
    expect(h.puts.map((p) => p.key)).toEqual([`${A}/reports/${R}.xlsx`]);
    expect([...h.puts[0].bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
  });
});
