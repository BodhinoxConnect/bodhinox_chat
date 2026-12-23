// The saved report migrations: a FORCE RLS table for admins (worker reads),
// value lists in step with saved-report-shape.ts and report-kinds.ts, every
// constraint added to an existing table NOT VALID and validated later, and the
// inventory, Prisma schema and checksums carrying the new table and columns.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';
import checksums from '../../../prisma/migration-checksums.json';
import { RUN_KINDS } from './report-kinds';
import { SAVED_CHANNELS, SAVED_FORMATS, SAVED_GROUPS, SAVED_METRICS, SAVED_RANGES } from './saved-report-shape';

const NAMES = ['20261123010000_analytics_saved_reports', '20261123011000_analytics_saved_reports_validate', '20261123012000_report_schedules_saved_report_idx'];
const sql = (name: string) => readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8')
  .replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
const [create, validate, index] = NAMES.map(sql);
const quoted = (text: string) => [...text.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);
const columns = (table: string) => ((inventory.tables as Record<string, { name: string }[]>)[table] ?? []).map((c) => c.name);

describe('saved report migrations', () => {
  it('records a checksum for each migration', () => {
    for (const name of NAMES) expect((checksums as Record<string, string>)[name], name).toMatch(/^[0-9a-f]{64}$/);
  });

  it('creates a FORCE RLS table that only admins and owners write, and the worker only reads', () => {
    expect(create).toContain('ALTER TABLE analytics_saved_reports ENABLE ROW LEVEL SECURITY;');
    expect(create).toContain('ALTER TABLE analytics_saved_reports FORCE ROW LEVEL SECURITY;');
    expect(create).toMatch(/CREATE POLICY tenant_read ON analytics_saved_reports FOR SELECT TO bodhinox_app\s+USING \(account_id = app_account_id\(\) AND app_write_allowed\('admin'\)\);/);
    expect(create).toMatch(/CREATE POLICY tenant_write ON analytics_saved_reports FOR ALL TO bodhinox_app\s+USING \(account_id = app_account_id\(\) AND app_write_allowed\('admin'\)\)\s+WITH CHECK \(account_id = app_account_id\(\) AND app_write_allowed\('admin'\)\);/);
    expect(create).toMatch(/CREATE POLICY worker_read ON analytics_saved_reports FOR SELECT TO bodhinox_worker\s+USING \(account_id = app_account_id\(\)\);/);
    expect(create).toContain('GRANT SELECT ON analytics_saved_reports TO bodhinox_worker;');
    expect(create).not.toMatch(/GRANT [^;]*(INSERT|UPDATE|DELETE)[^;]*ON analytics_saved_reports TO bodhinox_worker/);
    expect(create).toContain('CREATE UNIQUE INDEX analytics_saved_reports_name_idx ON analytics_saved_reports (account_id, lower(name));');
  });

  it('keeps the SQL value lists in step with the app', () => {
    const table = create.slice(create.indexOf('CREATE TABLE analytics_saved_reports'), create.indexOf('CREATE UNIQUE INDEX'));
    const line = (column: string) => table.split('\n').find((l) => l.trim().startsWith(column)) ?? '';
    expect(quoted(table.slice(table.indexOf('metrics text[]'), table.indexOf('group_by')))).toEqual([...SAVED_METRICS]);
    expect(quoted(line('group_by'))).toEqual([...SAVED_GROUPS]);
    expect(quoted(line('channel')).filter((v) => v !== 'all').concat('all').sort()).toEqual([...SAVED_CHANNELS].sort());
    expect(quoted(line('range_preset'))).toEqual([...SAVED_RANGES]);
    // 20270320300500 adds 'xlsx' (v3.0-e).
    expect(quoted(line('format')).filter((v, i, a) => a.indexOf(v) === i).sort()).toEqual(SAVED_FORMATS.filter((f) => f !== 'xlsx').sort());
    // 20261126000000_ads_report_kind widens these again for 'ads_summary', 20270207500000 for 'call_summary',
    // 20270217500000 for 'message_log', 20270316100500 for 'ticket_summary'.
    for (const check of create.match(/CHECK \(kind IN \([^)]*\)\)/g) ?? [])
      expect(quoted(check)).toEqual(RUN_KINDS.filter((k) => k !== 'ads_summary' && k !== 'call_summary' && k !== 'message_log' && k !== 'ticket_summary'));
    expect(create.match(/CHECK \(kind IN/g)).toHaveLength(2);
  });

  it('adds constraints to existing tables NOT VALID and validates each later; builds the index concurrently', () => {
    const added = [...create.matchAll(/ADD CONSTRAINT (\w+)[\s\S]*?NOT VALID;/g)].map((m) => m[1]).sort();
    const validated = [...validate.matchAll(/VALIDATE CONSTRAINT (\w+)/g)].map((m) => m[1]).sort();
    expect(added).toEqual(validated);
    expect(added).toHaveLength(5);
    expect(index.trim()).toBe('CREATE UNIQUE INDEX CONCURRENTLY report_schedules_saved_report_idx ON report_schedules (account_id, saved_report_id) WHERE saved_report_id IS NOT NULL;');
    expect(create).toContain('ON DELETE CASCADE NOT VALID');
  });

  it('lists the new table and columns in the inventory and the Prisma schema', () => {
    expect(columns('analytics_saved_reports')).toEqual(['id', 'account_id', 'name', 'metrics', 'group_by', 'channel', 'range_preset', 'from_day',
      'to_day', 'format', 'created_by', 'created_at', 'updated_at']);
    expect(columns('report_schedules')).toEqual(expect.arrayContaining(['saved_report_id', 'minute_local']));
    const prisma = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    expect(prisma).toContain('model analytics_saved_reports {');
    expect(prisma).toMatch(/saved_report_id String\? @db\.Uuid/);
    expect(prisma).toMatch(/minute_local Int @db\.SmallInt @default\(0\)/);
  });
});

describe('call summary report kind migrations (v2.0-f)', () => {
  const widen = sql('20270207500000_call_summary_report_kind');
  const check = sql('20270207500100_call_summary_report_kind_validate');

  it('lists every kind of its release in both checks, each NOT VALID, and validates both in the second migration', () => {
    const checks = [...widen.matchAll(/ADD CONSTRAINT (\w+)\s+CHECK \(kind IN \(([^)]*)\)\) NOT VALID;/g)];
    expect(checks.map((m) => m[1]).sort()).toEqual(['report_runs_kind_check', 'report_schedules_kind_check']);
    for (const m of checks) expect(quoted(m[2]).sort()).toEqual(RUN_KINDS.filter((k) => k !== 'message_log' && k !== 'ticket_summary').sort());
    expect(widen).toContain("SET LOCAL lock_timeout = '5s';");
    expect(widen).not.toContain('VALIDATE');
    expect([...check.matchAll(/ALTER TABLE (\w+) VALIDATE CONSTRAINT (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort())
      .toEqual(['report_runs.report_runs_kind_check', 'report_schedules.report_schedules_kind_check']);
    for (const name of ['20270207500000_call_summary_report_kind', '20270207500100_call_summary_report_kind_validate'])
      expect((checksums as Record<string, string>)[name], name).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('message log report kind migrations (v1.3-n)', () => {
  const widen = sql('20270217500000_message_log_report_kind');
  const check = sql('20270217500100_message_log_report_kind_validate');
  const index = sql('20270217500200_messages_outbound_log_idx');

  it('lists every kind of its release for report_runs, NOT VALID, and validates it later; schedules keep their kinds', () => {
    const checks = [...widen.matchAll(/ADD CONSTRAINT (\w+)\s+CHECK \(kind IN \(([^)]*)\)\) NOT VALID;/g)];
    expect(checks.map((m) => m[1])).toEqual(['report_runs_kind_check']);
    expect(quoted(checks[0][2]).sort()).toEqual(RUN_KINDS.filter((k) => k !== 'ticket_summary').sort());
    expect(widen).toContain("SET LOCAL lock_timeout = '5s';");
    expect(widen).not.toMatch(/ALTER TABLE report_schedules|VALIDATE CONSTRAINT/);
    expect(check).toContain('VALIDATE CONSTRAINT report_runs_kind_check;');
  });

  it('builds the messages index concurrently, alone in its file, and lists all three checksums', () => {
    const statements = index.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE INDEX CONCURRENTLY messages_outbound_log_idx\s+ON messages/);
    for (const name of ['20270217500000_message_log_report_kind', '20270217500100_message_log_report_kind_validate', '20270217500200_messages_outbound_log_idx'])
      expect((checksums as Record<string, string>)[name], name).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('ticket summary report kind migrations (v2.2-e)', () => {
  it('allow exactly RUN_KINDS for runs and all but the message log for schedules, one table per file, validated later', () => {
    for (const [name, constraint, kinds] of [
      ['20270316100500_ticket_summary_report_runs_kind', 'report_runs_kind_check', RUN_KINDS],
      ['20270316100600_ticket_summary_report_schedules_kind', 'report_schedules_kind_check', RUN_KINDS.filter((kind) => kind !== 'message_log')],
    ] as const) {
      const widen = sql(name);
      const checks = [...widen.matchAll(/ADD CONSTRAINT (\w+)\s+CHECK \(kind IN \(([^)]*)\)\) NOT VALID;/g)];
      expect(checks.map((m) => m[1])).toEqual([constraint]);
      expect(quoted(checks[0][2]).sort()).toEqual([...kinds].sort());
      expect(widen).not.toContain('VALIDATE CONSTRAINT');
    }
    const validate = sql('20270316100700_ticket_summary_report_kind_validate');
    for (const constraint of ['report_runs_kind_check', 'report_schedules_kind_check']) expect(validate).toContain(`VALIDATE CONSTRAINT ${constraint};`);
  });
});

describe('Excel format migrations (v3.0-e)', () => {
  it.each([
    ['20270320300100_report_runs_xlsx', '20270320300200_report_runs_xlsx_validate'],
    ['20270320300300_report_schedules_xlsx', '20270320300400_report_schedules_xlsx_validate'],
    ['20270320300500_saved_reports_xlsx', '20270320300600_saved_reports_xlsx_validate'],
  ])('%s widens its checks NOT VALID with every format of the app, and %s validates each', (add, check) => {
    const added = [...sql(add).matchAll(/ADD CONSTRAINT (\w+)([\s\S]*?)NOT VALID/g)];
    expect(added.length).toBeGreaterThan(0);
    expect([...sql(check).matchAll(/VALIDATE CONSTRAINT (\w+)/g)].map((m) => m[1]).sort()).toEqual(added.map((m) => m[1]).sort());
    const format = added.find((m) => m[1].endsWith('_format_check'))!;
    expect(quoted(format[2]).sort()).toEqual([...SAVED_FORMATS].sort());
    for (const name of [add, check]) expect((checksums as Record<string, string>)[name], name).toMatch(/^[0-9a-f]{64}$/);
  });
});
