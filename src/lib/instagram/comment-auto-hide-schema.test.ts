// igp-e migration inventory: wrapped and checksummed, checks NOT VALID then validated, the index alone in its file, and
// the app role gains only SELECT. comment-auto-hide.integration.test.ts covers behaviour.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const ACCOUNTS = '20270220200000_instagram_comment_auto_hide', ACTIONS = '20270220200010_instagram_comment_actions_source';
const VALIDATE = '20270220200100_instagram_comment_auto_hide_validate', INDEX = '20270220200200_instagram_comment_actions_auto_idx';
const dir = join(process.cwd(), 'prisma', 'migrations');
const sql = (name: string) => readFileSync(join(dir, name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it('every migration has a recorded checksum and sorts after the wave before it', () => {
  for (const name of [ACCOUNTS, ACTIONS, VALIDATE, INDEX]) expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
  const names = readdirSync(dir).sort();
  expect(names.indexOf('20270219400000_read_receipts_setting')).toBeGreaterThan(-1);
  expect(names.indexOf(ACCOUNTS)).toBeGreaterThan(names.indexOf('20270219400000_read_receipts_setting'));
});

it.each([ACCOUNTS, ACTIONS, VALIDATE])('%s is one transaction with a short lock wait', (name) => {
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
});

it('adds every check NOT VALID, validates it separately, and locks one table per file', () => {
  const added = [...(sql(ACCOUNTS) + sql(ACTIONS)).matchAll(/ADD CONSTRAINT (\w+)\s+CHECK [^;]*;/g)];
  expect(added).toHaveLength(4);
  for (const [statement, name] of added) {
    expect(statement).toMatch(/NOT VALID;$/);
    expect(sql(VALIDATE)).toContain(`VALIDATE CONSTRAINT ${name};`);
  }
  for (const name of [ACCOUNTS, ACTIONS]) expect(new Set([...sql(name).matchAll(/ALTER TABLE (\w+)/g)].map((m) => m[1])).size).toBe(1);
});

it('builds the unique index alone in its file', () => {
  expect(sql(INDEX)).toMatch(/^CREATE UNIQUE INDEX CONCURRENTLY [^;]*;$/);
});

it('grants the app role nothing but reading the rules', () => {
  expect((sql(ACCOUNTS) + sql(ACTIONS)).match(/GRANT[^;]*;/g))
    .toEqual(['GRANT SELECT (auto_hide_links, auto_hide_words, auto_hide_ai_spam) ON instagram_accounts TO bodhinox_app;']);
});

it('is in the schema inventory', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  expect(tables.instagram_accounts.map((c) => c.name)).toEqual(expect.arrayContaining(['auto_hide_links', 'auto_hide_words', 'auto_hide_ai_spam']));
  expect(tables.instagram_comment_actions.map((c) => c.name)).toEqual(expect.arrayContaining(['source', 'reason']));
});
