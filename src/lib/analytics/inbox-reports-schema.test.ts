// Backlog 318 migration inventory: one nullable text column on messages, nothing scanned or rewritten.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';
import { inboxReportsEnabled } from './inbox-reports-config';

const read = (...path: string[]) => readFileSync(join(process.cwd(), 'prisma', ...path), 'utf8').replace(/\r\n/g, '\n');

describe('messages.pricing_subtype (backlog 318)', () => {
  it('is one nullable column without default, check or backfill, and waits at most 5 s for its lock', () => {
    const sql = read('migrations', '20270411050000_messages_pricing_subtype', 'migration.sql').replace(/--[^\n]*/g, '').trim();
    expect(sql.replace(/\s+/g, ' ')).toBe("BEGIN; SET LOCAL lock_timeout = '5s'; ALTER TABLE messages ADD COLUMN pricing_subtype text; COMMIT;");
  });

  it('is in schema-inventory.json and schema.prisma', () => {
    const messages = (inventory.tables as unknown as Record<string, { name: string; type: string; nullable: boolean }[]>).messages;
    expect(messages.find((column) => column.name === 'pricing_subtype')).toMatchObject({ type: 'text', nullable: true });
    expect(read('schema.prisma').match(/model messages \{[\s\S]*?\n\}/)?.[0]).toContain('pricing_subtype String?');
  });
});

it('the switch is on only for exactly true', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'true ', 'yes']) expect(inboxReportsEnabled({ INBOX_REPORTS_ENABLED: value })).toBe(false);
  expect(inboxReportsEnabled({ INBOX_REPORTS_ENABLED: 'true' })).toBe(true);
});
