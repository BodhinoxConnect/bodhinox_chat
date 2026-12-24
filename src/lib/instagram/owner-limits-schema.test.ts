// igp-b migration inventory: wrapped and checksummed, checks NOT VALID then validated, indexes alone in their files, the
// app role gains only SELECT, and the run event list is a superset. owner-limits.integration.test.ts covers behaviour.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const ADD = '20270218500000_instagram_owner_limits', REPLY_AT = '20270218500010_instagram_public_reply_at', EVENT = '20270218500020_flow_run_events_limit_reached', VALIDATE = '20270218500100_instagram_owner_limits_validate', WAIT = '20270218500500_instagram_dm_wait_until';
const INDEXES = ['20270218500200_instagram_public_reply_hour_idx', '20270218500300_instagram_public_reply_post_idx', '20270218500600_instagram_dm_wait_idx'];
const COLUMNS = ['dm_hourly_limit', 'public_reply_hourly_limit', 'public_reply_post_limit', 'public_reply_every_n'];
const sql = (name: string) => readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();
const eventTypes = (name: string) =>
  [.../flow_run_events_event_type_check CHECK \(event_type IN \(([^)]*)\)/.exec(sql(name))![1].matchAll(/'(\w+)'/g)].map((m) => m[1]);

it('every migration has a recorded checksum', () => {
  for (const name of [ADD, REPLY_AT, EVENT, VALIDATE, WAIT, ...INDEXES]) expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
});

it.each([ADD, REPLY_AT, EVENT, VALIDATE, WAIT])('%s is one transaction with a short lock wait', (name) => {
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
});

it('adds every check NOT VALID and validates it separately', () => {
  const added = [...(sql(ADD) + sql(EVENT)).matchAll(/ADD CONSTRAINT (\w+)\s+CHECK [^;]*;/g)];
  expect(added.map((m) => m[1])).toEqual([...COLUMNS.map((c) => `instagram_accounts_${c}_check`), 'flow_run_events_event_type_check']);
  for (const [statement, name] of added) {
    expect(statement).toMatch(/NOT VALID;$/);
    expect(sql(VALIDATE)).toContain(`VALIDATE CONSTRAINT ${name};`);
  }
});

it('locks one table per file', () => {
  for (const name of [ADD, REPLY_AT, EVENT, WAIT]) expect(new Set([...sql(name).matchAll(/ALTER TABLE (\w+)/g)].map((m) => m[1])).size).toBe(1);
});

it('builds each index alone in its file', () => {
  for (const name of INDEXES) expect(sql(name)).toMatch(/^CREATE INDEX CONCURRENTLY [^;]*;$/);
});

it('grants the app role nothing but reading the limits', () => {
  expect((sql(ADD) + sql(REPLY_AT) + sql(EVENT) + sql(WAIT)).match(/GRANT[^;]*;/g)?.map((g) => g.replace(/\s+/g, ' ')))
    .toEqual([`GRANT SELECT (${COLUMNS.join(', ')}) ON instagram_accounts TO bodhinox_app;`]);
});

it('the run event list keeps every earlier value and adds limit_reached', () => {
  expect(eventTypes(EVENT)).toEqual([...eventTypes('20261110101300_phase12_event_checks'), 'limit_reached']);
});

it('is in the schema inventory', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  expect(tables.instagram_accounts.map((c) => c.name)).toEqual(expect.arrayContaining(COLUMNS));
  expect(tables.instagram_comment_events.map((c) => c.name)).toEqual(expect.arrayContaining(['public_reply_at', 'private_reply_wait_until']));
});
