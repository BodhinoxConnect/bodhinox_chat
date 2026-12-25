// The automation list's flow triggers (contact_created, tag_added, outside_hours):
// the migration widens flows_trigger_type_check to exactly the shared trigger
// list, re-adds it NOT VALID after every earlier re-add, validates it in a later
// file, and destroys nothing else. schema-inventory.json carries the new values.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import inventory from '../../../prisma/schema-inventory.json';
import checksums from '../../../prisma/migration-checksums.json';
import { FLOW_TRIGGER_TYPES } from './types';

const MIGRATIONS = join(process.cwd(), 'prisma', 'migrations');
const migrations = readdirSync(MIGRATIONS).filter((name) => /^\d{14}_/.test(name)).sort();
const sql = (name: string) => readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8').replace(/--[^\n]*/g, '');
const ADD = '20261123014000_flow_event_triggers';
const VALIDATE = '20261123015000_flow_event_triggers_validate';
// Batch 5 re-adds the check again with the event feed's triggers (flows/event-start.ts).
const BATCH5 = '20261205006000_flow_domain_event_triggers';
const BATCH5_VALIDATE = '20261205006100_flow_domain_event_triggers_validate';
// P3 row 10a (Rules into Flows) re-adds it again with tag_removed, field_changed, conversation_assigned and contact_date.
const ROW10A = '20270127100000_flow_rules_into_flows_triggers';
const ROW10A_VALIDATE = '20270127100100_flow_rules_into_flows_triggers_validate';
// P3 row 10 (the rest of the parity table) re-adds it again with message_received, button_reply and schedule.
const ROW10 = '20270127100900_flow_rules_into_flows_more_triggers';
const ROW10_VALIDATE = '20270127101000_flow_rules_into_flows_more_triggers_validate';
// v2.4-b re-adds it again with ig_shared_post (a post or reel shared into an Instagram DM).
const SHARED_POST = '20270305100000_flow_ig_shared_post_trigger';
const SHARED_POST_VALIDATE = '20270305100100_flow_ig_shared_post_trigger_validate';
// Backlog 348 re-adds it again with payment_failed and refund_completed.
const LATEST = '20270401120200_flow_payment_event_triggers';
const LATEST_VALIDATE = '20270401120300_flow_payment_event_triggers_validate';

const inList = (text: string): string[] => {
  const match = /trigger_type\s+IN\s*\(([^)]*)\)/.exec(text);
  return match ? [...match[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]) : [];
};

describe('flow event trigger migration', () => {
  it('ships both migrations with recorded checksums', () => {
    expect(migrations).toEqual(expect.arrayContaining([ADD, VALIDATE, BATCH5, BATCH5_VALIDATE, ROW10A, ROW10A_VALIDATE, ROW10, ROW10_VALIDATE, SHARED_POST, SHARED_POST_VALIDATE, LATEST, LATEST_VALIDATE]));
    for (const name of [ADD, VALIDATE, BATCH5, BATCH5_VALIDATE, ROW10A, ROW10A_VALIDATE, ROW10, ROW10_VALIDATE, SHARED_POST, SHARED_POST_VALIDATE, LATEST, LATEST_VALIDATE]) expect((checksums as Record<string, string>)[name], name).toMatch(/^[0-9a-f]{64}$/);
  });

  it('widens the trigger check to every flow trigger type', () => {
    expect(inList(sql(LATEST)).sort()).toEqual([...FLOW_TRIGGER_TYPES].sort());
    for (const type of ['contact_created', 'tag_added', 'outside_hours', 'tag_removed', 'field_changed', 'conversation_assigned', 'contact_date', 'message_received', 'button_reply', 'schedule', 'ig_shared_post', 'payment_failed', 'refund_completed']) expect(FLOW_TRIGGER_TYPES).toContain(type);
  });

  it('is the last migration that re-adds the trigger check, so a fresh database ends on the superset', () => {
    const readds = migrations.filter((name) => /ADD CONSTRAINT flows_trigger_type_check\b/.test(sql(name)));
    expect(readds[readds.length - 1]).toBe(LATEST);
    // Every earlier list is a subset of this one.
    const latest = new Set(inList(sql(LATEST)));
    for (const name of readds) for (const value of inList(sql(name))) expect(latest.has(value), `${name}: ${value}`).toBe(true);
  });

  it('adds the check NOT VALID and validates it in the later file', () => {
    for (const [add, validate] of [[ADD, VALIDATE], [BATCH5, BATCH5_VALIDATE], [ROW10A, ROW10A_VALIDATE], [ROW10, ROW10_VALIDATE], [SHARED_POST, SHARED_POST_VALIDATE], [LATEST, LATEST_VALIDATE]]) {
      expect(sql(add)).toMatch(/ADD CONSTRAINT flows_trigger_type_check[\s\S]*NOT VALID/);
      expect(sql(validate)).toMatch(/VALIDATE CONSTRAINT flows_trigger_type_check/);
      expect(migrations.indexOf(validate)).toBeGreaterThan(migrations.indexOf(add));
    }
  });

  it('drops nothing but the re-added check', () => {
    for (const name of [ADD, VALIDATE, BATCH5, BATCH5_VALIDATE, ROW10A, ROW10A_VALIDATE, ROW10, ROW10_VALIDATE, SHARED_POST, SHARED_POST_VALIDATE, LATEST, LATEST_VALIDATE]) {
      const text = sql(name);
      expect(text, name).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM|ALTER COLUMN)\b/i);
      for (const drop of text.match(/\bDROP\s+\w+[^;]*/gi) ?? []) expect(drop, name).toMatch(/DROP CONSTRAINT IF EXISTS flows_trigger_type_check/);
    }
  });

  it('keeps the schema inventory in step', () => {
    const flows = (inventory.tables as Record<string, { name: string; definition: string }[]>).flows;
    const definition = flows.find((c) => c.name === 'trigger_type')?.definition ?? '';
    for (const type of FLOW_TRIGGER_TYPES) expect(definition).toContain(`'${type}'`);
  });
});
