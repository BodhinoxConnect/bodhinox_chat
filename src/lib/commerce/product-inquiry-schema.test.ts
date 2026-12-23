// v3.0-h migration inventory: one nullable column on messages, additively. schema-inventory.json and schema.prisma carry it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';

const NAME = '20270319400000_message_referred_product';
// The newest migration of the branch this was built on (wave 35).
const NEWEST_BEFORE = '20270314400300_campaign_cost_tables';
const read = (...path: string[]) => readFileSync(join(process.cwd(), 'prisma', ...path), 'utf8').replace(/\r\n/g, '\n');
const sql = read('migrations', NAME, 'migration.sql').replace(/--[^\n]*/g, '').trim();

describe('product question schema (v3.0-h)', () => {
  it('only adds a nullable column and waits at most 5 s for its lock', () => {
    expect(sql).toMatch(/^BEGIN;\s*SET LOCAL lock_timeout = '5s';\s*ALTER TABLE messages ADD COLUMN referred_product_retailer_id TEXT;\s*COMMIT;$/);
    expect(sql).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN|REFERENCES|DEFAULT)\b/i);
  });

  it('sorts after the newest migration it was built on', () => {
    expect(existsSync(join(process.cwd(), 'prisma', 'migrations', NEWEST_BEFORE))).toBe(true);
    expect(NAME > NEWEST_BEFORE).toBe(true);
  });

  it('is listed in schema-inventory.json and schema.prisma', () => {
    const messages = (inventory.tables as unknown as Record<string, { name: string; type: string; nullable: boolean }[]>).messages;
    const model = read('schema.prisma').match(/model messages \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(messages.find((column) => column.name === 'referred_product_retailer_id')).toMatchObject({ type: 'text', nullable: true });
    expect(model).toContain('referred_product_retailer_id String?');
  });
});
