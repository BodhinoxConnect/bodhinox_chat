// v3.3-a migration inventory: wrapped and checksummed, one busy table per file, the checks NOT VALID then validated, forced
// row-level security, and the app role gains only SELECT. comment-flow.integration.test.ts covers behaviour.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const CURSORS = '20270417100000_instagram_public_reply_rotation', VARIANT = '20270417100010_instagram_comment_events_public_reply_variant';
const VALIDATE = '20270417100100_instagram_public_reply_rotation_validate';
const dir = join(process.cwd(), 'prisma', 'migrations');
const sql = (name: string) => readFileSync(join(dir, name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it.each([CURSORS, VARIANT, VALIDATE])('%s is one transaction with a short lock wait and a recorded checksum', (name) => {
  expect(readdirSync(dir)).toContain(name);
  expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
});

it('changes one live table per file, and validates both checks separately', () => {
  const altered = (name: string) => [...new Set([...sql(name).matchAll(/ALTER TABLE (\w+)/g)].map((m) => m[1]))].sort();
  expect(altered(CURSORS)).toEqual(['instagram_accounts', 'instagram_public_reply_cursors']);
  expect(altered(VARIANT)).toEqual(['instagram_comment_events']);
  expect(sql(CURSORS)).toMatch(/CHECK \(public_reply_min_wordings BETWEEN 1 AND 5\) NOT VALID;/);
  expect(sql(VARIANT)).toMatch(/BETWEEN 0 AND 4\) NOT VALID;/);
  expect(sql(VALIDATE).match(/VALIDATE CONSTRAINT \w+/g)).toEqual([
    'VALIDATE CONSTRAINT instagram_accounts_public_reply_min_wordings_check',
    'VALIDATE CONSTRAINT instagram_comment_events_public_reply_variant_check']);
});

it('forces row-level security and lets the app role only read', () => {
  expect(sql(CURSORS)).toContain('ALTER TABLE instagram_public_reply_cursors ENABLE ROW LEVEL SECURITY;');
  expect(sql(CURSORS)).toContain('ALTER TABLE instagram_public_reply_cursors FORCE ROW LEVEL SECURITY;');
  expect((sql(CURSORS) + sql(VARIANT) + sql(VALIDATE)).match(/GRANT[^;]*;/g)).toEqual([
    'GRANT SELECT ON instagram_public_reply_cursors TO bodhinox_app;',
    'GRANT SELECT, INSERT, UPDATE ON instagram_public_reply_cursors TO bodhinox_worker;',
    'GRANT SELECT (public_reply_min_wordings) ON instagram_accounts TO bodhinox_app;']);
});

it('is in the schema inventory', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  const names = (table: string) => tables[table].map((c) => c.name);
  expect(names('instagram_public_reply_cursors')).toEqual(['account_id', 'instagram_account_id', 'next_index', 'last_text_hash', 'updated_at']);
  expect(names('instagram_accounts')).toContain('public_reply_min_wordings');
  expect(names('instagram_comment_events')).toContain('public_reply_variant');
});
