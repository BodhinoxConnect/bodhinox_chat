// Backlog 262 migration inventory: wrapped and checksummed, additive, the check NOT VALID then validated, and the app role gains only
// SELECT on what the settings page shows. send-limits.integration.test.ts covers behaviour.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import checksums from '../../../prisma/migration-checksums.json';
import inventory from '../../../prisma/schema-inventory.json';

const COLUMNS = '20270425140000_instagram_send_limits', VALIDATE = '20270425140100_instagram_send_limits_validate';
const sql = (name: string) => readFileSync(join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '').trim();

it.each([COLUMNS, VALIDATE])('%s has a checksum and is one transaction with a short lock wait on instagram_accounts only', (name) => {
  expect((checksums as Record<string, string>)[name]).toMatch(/^[0-9a-f]{64}$/);
  expect(sql(name)).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  expect(sql(name)).toMatch(/COMMIT;$/);
  expect(new Set([...sql(name).matchAll(/ALTER TABLE (\w+)/g)].map((m) => m[1]))).toEqual(new Set(['instagram_accounts']));
  expect(sql(name)).not.toMatch(/DROP|DELETE|UPDATE/);
});

it('adds nullable columns, checks NOT VALID and validates separately; the app role reads all but the pacing column', () => {
  expect(sql(COLUMNS)).not.toMatch(/ADD COLUMN[^,;]*NOT NULL/);
  expect(sql(COLUMNS)).toMatch(/IN \('rate', 'blocked'\)\) NOT VALID;/);
  expect(sql(VALIDATE)).toContain('VALIDATE CONSTRAINT instagram_accounts_sends_paused_reason_check;');
  expect((sql(COLUMNS) + sql(VALIDATE)).match(/GRANT[^;]*;/g)).toEqual(['GRANT SELECT (sends_paused_until, sends_paused_reason, public_reply_refused_at) ON instagram_accounts TO bodhinox_app;']);
  for (const name of ['sends_paused_until', 'sends_paused_reason', 'public_reply_refused_at', 'send_next_at']) expect(JSON.stringify(inventory)).toContain(`"name":"${name}"`);
});
