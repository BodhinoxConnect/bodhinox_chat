// v1.1-c migration inventory: the phone-app reply pause adds four columns, additively, and
// schema-inventory.json and schema.prisma carry them (contracts.ts reads the inventory). The
// database behaviour is covered by phone-app-pause.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';

const MIGRATION = join(process.cwd(), 'prisma', 'migrations', '20270205000000_phone_app_reply_pause', 'migration.sql');
const sql = readFileSync(MIGRATION, 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
const prisma = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');

const column = (table: string, name: string) =>
  ((inventory.tables as unknown as Record<string, { name: string; type: string; nullable: boolean; default: string | null }[]>)[table] ?? [])
    .find((c) => c.name === name);
const model = (name: string) => prisma.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';

describe('phone-app reply pause schema (v1.1-c)', () => {
  it('is additive, bounded and waits at most 5 s for locks', () => {
    expect(sql).toMatch(/SET LOCAL lock_timeout = '5s';/);
    expect(sql).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN)\b/i);
    expect(sql).toMatch(/ALTER TABLE conversations ADD COLUMN phone_app_reply_at TIMESTAMPTZ;/);
    expect(sql).toMatch(/ALTER TABLE conversations ADD COLUMN phone_app_paused_until TIMESTAMPTZ;/);
    expect(sql).toMatch(/ALTER TABLE whatsapp_config ADD COLUMN phone_app_last_seen_at TIMESTAMPTZ;/);
    expect(sql).toMatch(/phone_app_pause_minutes INTEGER NOT NULL DEFAULT 240/);
    expect(sql).toMatch(/CHECK \(phone_app_pause_minutes BETWEEN 15 AND 1440\)/);
  });

  it('lists the browser-visible columns in schema-inventory.json', () => {
    expect(column('conversations', 'phone_app_reply_at')).toMatchObject({ type: 'timestamptz', nullable: true });
    expect(column('conversations', 'phone_app_paused_until')).toMatchObject({ type: 'timestamptz', nullable: true });
    expect(column('messages', 'coexistence_origin')).toMatchObject({ type: 'text', nullable: true });
    expect(column('ai_configs', 'phone_app_pause_minutes')).toMatchObject({ type: 'integer', nullable: false, default: '240' });
    // Read raw by the server only (v1.1-e), like the other coexistence columns.
    expect(column('whatsapp_config', 'phone_app_last_seen_at')).toBeUndefined();
  });

  it('carries every new column in schema.prisma', () => {
    expect(model('conversations')).toMatch(/phone_app_reply_at DateTime\? @db\.Timestamptz\(6\)/);
    expect(model('conversations')).toMatch(/phone_app_paused_until DateTime\? @db\.Timestamptz\(6\)/);
    expect(model('whatsapp_config')).toMatch(/phone_app_last_seen_at DateTime\? @db\.Timestamptz\(6\)/);
    expect(model('ai_configs')).toMatch(/phone_app_pause_minutes Int @default\(240\)/);
  });
});
