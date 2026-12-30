// Backlog 315 migrations: what the trigger lets in, that it cannot stop a heartbeat, and the inventory.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import inventory from '../../prisma/schema-inventory.json';
import { OFFLINE_AFTER_MS } from './presence';

const read = (...path: string[]) => readFileSync(join(process.cwd(), 'prisma', ...path), 'utf8').replace(/\r\n/g, '\n');
const trigger = read('migrations', '20270411060200_presence_spans_trigger', 'migration.sql').replace(/--[^\n]*/g, '');

it('uses the same time to offline as the rest of the app', () => {
  // 3 seconds is how long turning on or off waits, not how long somebody counts as here.
  const seconds = [...trigger.replace("statement_timestamp() + interval '3 seconds'", '').matchAll(/interval '(\d+) seconds'/g), ...read('..', 'src', 'lib', 'analytics', 'availability.ts').matchAll(/interval '(\d+) seconds'/g)];
  expect(seconds.length).toBeGreaterThan(5);
  for (const [, value] of seconds) expect(Number(value) * 1000).toBe(OFFLINE_AFTER_MS);
});

it('keeps heartbeats out by a WHEN, catches the errors of ending and of starting each, and waits at most half a second for a lock', () => {
  const body = trigger.slice(trigger.indexOf('CREATE FUNCTION record_presence_span'), trigger.indexOf('REVOKE ALL ON FUNCTION record_presence_span'));
  expect(body).toMatch(/SECURITY DEFINER\s+SET search_path = public, pg_temp SET lock_timeout = '500ms'/);
  expect(body.match(/EXCEPTION WHEN OTHERS THEN/g)).toHaveLength(2);
  expect(body.slice(0, body.indexOf('BEGIN\n  BEGIN'))).not.toContain(':='); // no default that could fail outside the block
  expect(trigger).toMatch(/AFTER UPDATE ON member_presence\s+FOR EACH ROW WHEN \(/);
});

it('is in schema-inventory.json and schema.prisma', () => {
  const tables = inventory.tables as unknown as Record<string, { name: string }[]>;
  const schema = read('schema.prisma');
  for (const [table, columns] of [['presence_recording', ['account_id', 'enabled', 'since', 'changed_at', 'changed_by']],
    ['member_presence_spans', ['id', 'account_id', 'user_id', 'status', 'started_at', 'ended_at']]] as const) {
    expect(tables[table].map((column) => column.name)).toEqual(columns);
    const model = schema.match(new RegExp(`model ${table} \\{[\\s\\S]*?\\n\\}`))?.[0];
    for (const column of columns) expect(model).toContain(`  ${column} `);
  }
});
