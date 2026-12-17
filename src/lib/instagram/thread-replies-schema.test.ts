// igp-a migration inventory: both migrations are wrapped and checksummed, the check is added NOT VALID and validated in
// the second one, and the app role gains only SELECT on the new account column. thread-replies.integration.test.ts
// covers the database behaviour.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const ADD = '20270217400000_instagram_thread_replies', VALIDATE = '20270217400100_instagram_thread_replies_validate';
const sql = (name: string) => readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it.each([ADD, VALIDATE])('%s is one transaction with a short lock wait and a recorded checksum', (name) => {
  expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
});

it('adds the check NOT VALID and validates it separately', () => {
  expect(sql(ADD)).toMatch(/ADD CONSTRAINT instagram_comment_events_parent_comment_id_check\s+CHECK \([^;]*\) NOT VALID;/);
  expect(sql(VALIDATE)).toContain('VALIDATE CONSTRAINT instagram_comment_events_parent_comment_id_check;');
});

it('grants the app role nothing but reading the account setting', () => {
  expect(sql(ADD).match(/GRANT[^;]*;/g)).toEqual(['GRANT SELECT (ignore_thread_replies) ON instagram_accounts TO bodhinox_app;']);
});

it('is in the schema inventory', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  expect(tables.instagram_comment_events.map((c) => c.name)).toContain('parent_comment_id');
  expect(tables.instagram_accounts.map((c) => c.name)).toContain('ignore_thread_replies');
});
