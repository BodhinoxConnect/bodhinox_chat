// v1.1-f migration inventory: conversation_presence is one new table with forced RLS, no realtime
// outbox trigger, and it is not a data-gateway resource. Database behaviour is covered by
// conversation-presence.integration.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';
import { resources } from '@/lib/data/contracts';

const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20270206100000_conversation_presence', 'migration.sql'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/--[^\n]*/g, '');

describe('conversation_presence schema (v1.1-f)', () => {
  it('is additive, forces RLS and has no outbox trigger', () => {
    expect(sql.trimStart().startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(sql).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN)\b/i);
    expect(sql).toMatch(/ALTER TABLE conversation_presence ENABLE ROW LEVEL SECURITY;/);
    expect(sql).toMatch(/ALTER TABLE conversation_presence FORCE ROW LEVEL SECURITY;/);
    expect(sql).not.toMatch(/domain_outbox/);
    expect(sql).toMatch(/GRANT UPDATE \(last_seen_at, typing_at\) ON conversation_presence TO bodhinox_app;/);
  });

  it('is in the inventory but never a browser data-gateway resource', () => {
    expect(Object.keys(inventory.tables)).toContain('conversation_presence');
    expect(resources).not.toHaveProperty('conversation_presence');
  });
});
