// fix-d migration inventory: wrapped and checksummed, the check NOT VALID then validated, the index alone in its file, and
// the app role gains only SELECT. comment-auto-hide.integration.test.ts covers behaviour.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const COLUMN = '20270308400000_instagram_auto_hide_hourly_limit', VALIDATE = '20270308400100_instagram_auto_hide_hourly_limit_validate';
const INDEX = '20270308400200_instagram_comment_actions_auto_hour_idx', BEFORE = '20270307100000_instagram_caption_codes';
const dir = join(process.cwd(), 'prisma', 'migrations');
const sql = (name: string) => readFileSync(join(dir, name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it('every migration has a recorded checksum and sorts after the wave before it', () => {
  const names = readdirSync(dir).sort();
  expect(names.indexOf(BEFORE)).toBeGreaterThan(-1);
  for (const name of [COLUMN, VALIDATE, INDEX]) {
    expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
    expect(names.indexOf(name)).toBeGreaterThan(names.indexOf(BEFORE));
  }
});

it.each([COLUMN, VALIDATE])('%s is one transaction with a short lock wait, on instagram_accounts only', (name) => {
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
  expect(new Set([...sql(name).matchAll(/ALTER TABLE (\w+)/g)].map((m) => m[1]))).toEqual(new Set(['instagram_accounts']));
});

it('adds the check NOT VALID and validates it separately', () => {
  expect(sql(COLUMN)).toMatch(/ADD CONSTRAINT instagram_accounts_auto_hide_hourly_limit_check\s+CHECK \(auto_hide_hourly_limit BETWEEN 1 AND 1000\) NOT VALID;/);
  expect(sql(VALIDATE)).toContain('VALIDATE CONSTRAINT instagram_accounts_auto_hide_hourly_limit_check;');
});

it('builds the index alone in its file', () => {
  expect(sql(INDEX)).toMatch(/^CREATE INDEX CONCURRENTLY [^;]*;$/);
});

it('grants the app role nothing but reading the limit', () => {
  expect((sql(COLUMN) + sql(VALIDATE) + sql(INDEX)).match(/GRANT[^;]*;/g)).toEqual(['GRANT SELECT (auto_hide_hourly_limit) ON instagram_accounts TO bodhinox_app;']);
});

it('is in the schema inventory', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  expect(tables.instagram_accounts.map((c) => c.name)).toContain('auto_hide_hourly_limit');
});
