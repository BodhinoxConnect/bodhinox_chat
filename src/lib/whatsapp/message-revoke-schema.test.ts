// v1.1-r migration inventory: two nullable columns on messages with their checks, additively; the checks are added
// NOT VALID and validated on their own. schema-inventory.json and schema.prisma carry the columns.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';

const read = (...path: string[]) => readFileSync(join(process.cwd(), 'prisma', ...path), 'utf8').replace(/\r\n/g, '\n');
const migration = (name: string) => read('migrations', name, 'migration.sql').replace(/--[^\n]*/g, '');
const add = migration('20270212500000_message_revoke');
const validate = migration('20270212500100_message_revoke_validate');
const COLUMNS = ['deleted_by_customer_at', 'deleted_in_phone_app_at'];
const CHECKS = ['messages_deleted_by_customer_check', 'messages_deleted_in_phone_app_check'];

describe('deleted message schema (v1.1-r)', () => {
  it('is additive and waits at most 5 s for locks', () => {
    for (const sql of [add, validate]) {
      expect(sql).toMatch(/BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
      expect(sql).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN)\b/i);
    }
    for (const column of COLUMNS) expect(add).toContain(`ALTER TABLE messages ADD COLUMN ${column} TIMESTAMPTZ;`);
  });

  it('adds both checks NOT VALID and validates them in the next migration', () => {
    expect(add.match(/NOT VALID;/g)).toHaveLength(2);
    expect(add).not.toContain('VALIDATE CONSTRAINT');
    for (const check of CHECKS) {
      expect(add).toContain(`ADD CONSTRAINT ${check}`);
      expect(validate).toContain(`VALIDATE CONSTRAINT ${check};`);
    }
  });

  it('lists the columns in schema-inventory.json and schema.prisma', () => {
    const messages = (inventory.tables as unknown as Record<string, { name: string; type: string; nullable: boolean }[]>).messages;
    const model = read('schema.prisma').match(/model messages \{[\s\S]*?\n\}/)?.[0] ?? '';
    for (const name of COLUMNS) {
      expect(messages.find((column) => column.name === name)).toMatchObject({ type: 'timestamptz', nullable: true });
      expect(model).toContain(`${name} DateTime? @db.Timestamptz(6)`);
    }
  });
});
