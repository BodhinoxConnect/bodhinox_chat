// v2.4-j migration inventory: two nullable columns on messages and their pair check, additively; the check is added
// NOT VALID and validated on its own. schema-inventory.json and schema.prisma carry the columns.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';

const read = (...path: string[]) => readFileSync(join(process.cwd(), 'prisma', ...path), 'utf8').replace(/\r\n/g, '\n');
const migration = (name: string) => read('migrations', name, 'migration.sql').replace(/--[^\n]*/g, '');
const add = migration('20270303300000_message_hide');
const validate = migration('20270303300100_message_hide_validate');

describe('hidden message schema (v2.4-j)', () => {
  it('is additive and waits at most 5 s for locks', () => {
    for (const sql of [add, validate]) {
      expect(sql).toMatch(/BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
      expect(sql).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN)\b/i);
    }
    expect(add).toContain('ALTER TABLE messages ADD COLUMN hidden_at TIMESTAMPTZ;');
    expect(add).toContain('ALTER TABLE messages ADD COLUMN hidden_by UUID;');
    expect(add).not.toMatch(/REFERENCES|DEFAULT/i);
  });

  it('adds the pair check NOT VALID and validates it in the next migration', () => {
    expect(add.match(/NOT VALID;/g)).toHaveLength(1);
    expect(add).not.toContain('VALIDATE CONSTRAINT');
    expect(add).toContain('ADD CONSTRAINT messages_hidden_pair_check');
    expect(add).toContain('CHECK ((hidden_at IS NULL) = (hidden_by IS NULL)) NOT VALID;');
    expect(validate).toContain('VALIDATE CONSTRAINT messages_hidden_pair_check;');
  });

  it('lists the columns in schema-inventory.json and schema.prisma', () => {
    const messages = (inventory.tables as unknown as Record<string, { name: string; type: string; nullable: boolean }[]>).messages;
    const model = read('schema.prisma').match(/model messages \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(messages.find((column) => column.name === 'hidden_at')).toMatchObject({ type: 'timestamptz', nullable: true });
    expect(messages.find((column) => column.name === 'hidden_by')).toMatchObject({ type: 'uuid', nullable: true });
    expect(model).toContain('hidden_at DateTime? @db.Timestamptz(6)');
    expect(model).toContain('hidden_by String? @db.Uuid');
  });
});
