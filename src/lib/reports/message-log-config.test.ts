import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MESSAGE_LOG_STATUSES, messageLogEnabled } from './message-log-config';

it("is on only when MESSAGE_LOG_ENABLED is exactly 'true'", () => {
  expect(messageLogEnabled({ MESSAGE_LOG_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', 'true ', '1', 'false']) expect(messageLogEnabled({ MESSAGE_LOG_ENABLED: value })).toBe(false);
});

it('lists every status the newest messages_status_check allows', () => {
  const root = join(process.cwd(), 'prisma', 'migrations');
  const newest = readdirSync(root).filter((name) => /^\d/.test(name)).sort()
    .map((name) => readFileSync(join(root, name, 'migration.sql'), 'utf8'))
    .flatMap((sql) => [...sql.matchAll(/CONSTRAINT "?messages_status_check"?\s+CHECK\s*([\s\S]*?);/g)].map((m) => m[1])).at(-1);
  expect([...(newest ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...MESSAGE_LOG_STATUSES].sort());
});
