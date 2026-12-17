// igp-d migration inventory: the migration is wrapped and checksummed, its action list is the code's, and
// schema-inventory.json carries the new table. comment-moderation.integration.test.ts covers the database behaviour.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';
import { MODERATION_ACTIONS } from './comment-moderation';

const NAME = '20270215600000_instagram_comment_actions';
const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', NAME, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it('is one transaction with a short lock wait, forced RLS and a recorded checksum', () => {
  expect((checksums as Record<string, string>)[NAME]).toMatch(/^[0-9a-f]{64}$/);
  expect(sql).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql).toMatch(/COMMIT;$/);
  expect(sql).toContain('ALTER TABLE instagram_comment_actions FORCE ROW LEVEL SECURITY');
  expect(sql).toMatch(/CREATE UNIQUE INDEX instagram_comment_actions_one_queued_idx[\s\S]*?WHERE status = 'queued'/);
});

it('allows exactly the actions the code knows', () => {
  expect([...(/action IN \(([^)]*)\)/.exec(sql)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...MODERATION_ACTIONS]);
});

it('is in the schema inventory with every column', () => {
  const entry = (inventory.tables as unknown as Record<string, { name: string }[] | { columns: { name: string }[] }>).instagram_comment_actions;
  expect((Array.isArray(entry) ? entry : entry.columns).map((c) => c.name)).toEqual(['id', 'account_id', 'instagram_account_id', 'media_id', 'comment_id',
    'action', 'reply_text', 'status', 'result_id', 'error_code', 'requested_by', 'created_at', 'updated_at',
    // igp-e (20270220200010)
    'source', 'reason']);
});
