// v3.0-d: contact field conditions of routing rules (parsing and matching; the database side is in routing-v2.integration.test.ts).
import { describe, expect, it } from 'vitest';

import {
  fieldConditionHolds, MAX_FIELD_VALUE, parseConditions, readRule, routingV2Enabled, ruleMatches,
  type ContactFacts, type ContactFieldCondition, type RoutingContext,
} from './routing';

const FIELD = '11111111-1111-4111-8111-111111111111';
const GONE = '22222222-2222-4222-8222-222222222222';
const parse = (contact_fields: unknown, allow = true) => parseConditions({ contact_fields }, false, allow);
const facts = (fields: Partial<ContactFacts['fields']> = {}, custom: [string, string | null][] = []): ContactFacts =>
  ({ fields: { name: null, email: null, company: null, city: null, phone: null, ...fields }, custom: new Map(custom) });

describe('parseConditions: contact_fields', () => {
  it('is on for exactly "true"', () => {
    expect(routingV2Enabled({ ROUTING_V2_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', ' true']) expect(routingV2Enabled({ ROUTING_V2_ENABLED: value })).toBe(false);
  });
  it('is refused unless the caller allows it, and normalised when it does', () => {
    const list = [{ field: 'city', op: 'equals', value: '  Hyderabad  CITY ' }, { custom_field_id: FIELD.toUpperCase(), op: 'contains', value: 'Gold' }];
    expect(parse(list, false)).toBeNull();
    expect(parse(list)).toEqual({ contact_fields: [{ field: 'city', op: 'equals', value: 'hyderabad city' }, { custom_field_id: FIELD, op: 'contains', value: 'gold' }] });
    expect(parse([], false)).toEqual({});
  });
  it('keeps only the digits of a phone value and drops the value of is_set', () => {
    expect(parse([{ field: 'phone', op: 'starts_with', value: '+91 98-76' }])).toEqual({ contact_fields: [{ field: 'phone', op: 'starts_with', value: '919876' }] });
    expect(parse([{ field: 'email', op: 'is_set', value: 'x' }])).toEqual({ contact_fields: [{ field: 'email', op: 'is_set' }] });
  });
  it.each([
    ['too many', Array(6).fill({ field: 'city', op: 'is_set' })],
    ['not a list', { field: 'city', op: 'is_set' }],
    ['unknown field', [{ field: 'owner_id', op: 'is_set' }]],
    ['unknown op', [{ field: 'city', op: 'regex', value: 'x' }]],
    ['no field', [{ op: 'is_set' }]],
    ['both fields', [{ field: 'city', custom_field_id: FIELD, op: 'is_set' }]],
    ['bad id', [{ custom_field_id: 'x', op: 'is_set' }]],
    ['extra key', [{ field: 'city', op: 'is_set', sql: '1' }]],
    ['blank value', [{ field: 'city', op: 'equals', value: '  ' }]],
    ['no value', [{ field: 'city', op: 'equals' }]],
    ['number value', [{ field: 'city', op: 'equals', value: 5 }]],
    ['long value', [{ field: 'city', op: 'equals', value: 'x'.repeat(MAX_FIELD_VALUE + 1) }]],
    ['phone without digits', [{ field: 'phone', op: 'equals', value: 'abc' }]],
  ])('refuses %s', (_name, list) => { expect(parse(list)).toBeNull(); });
  it('reads a stored rule with them whatever the switch says', () => {
    expect(readRule({ conditions: { contact_fields: [{ field: 'city', op: 'is_set' }] }, assign_to: { mode: 'member', user_id: FIELD } })?.conditions)
      .toEqual({ contact_fields: [{ field: 'city', op: 'is_set' }] });
  });
});

describe('matching', () => {
  const holds = (condition: ContactFieldCondition, f: ContactFacts) => fieldConditionHolds(condition, f);
  it.each([
    ['equals', 'hyderabad', true, false],
    ['not_equals', 'hyderabad', false, true],
    ['contains', 'dera', true, false],
    ['starts_with', 'hyder', true, false],
    ['is_set', undefined, true, false],
    ['is_not_set', undefined, false, true],
  ] as const)('%s', (op, value, filled, empty) => {
    const condition = { field: 'city' as const, op, value };
    expect(holds(condition, facts({ city: ' Hyderabad ' }))).toBe(filled);
    expect(holds(condition, facts({ city: null }))).toBe(empty);
    expect(holds(condition, facts({ city: '  ' }))).toBe(empty);
    // The same on a custom field without a value.
    const custom = { custom_field_id: FIELD, op, value };
    expect(holds(custom, facts({}, [[FIELD, 'HYDERABAD']]))).toBe(filled);
    expect(holds(custom, facts({}, [[FIELD, null]]))).toBe(empty);
  });
  it('compares only the digits of a phone number', () => {
    const f = facts({ phone: '+91 98765-43210' });
    expect(holds({ field: 'phone', op: 'equals', value: '919876543210' }, f)).toBe(true);
    expect(holds({ field: 'phone', op: 'starts_with', value: '91987' }, f)).toBe(true);
    expect(holds({ field: 'phone', op: 'is_not_set' }, facts({ phone: '+' }))).toBe(true);
  });
  it.each(['equals', 'not_equals', 'contains', 'starts_with', 'is_set', 'is_not_set'] as const)('a deleted custom field never matches (%s)', (op) => {
    expect(holds({ custom_field_id: GONE, op, value: 'x' }, facts({}, [[FIELD, 'x']]))).toBe(false);
  });
  it('a rule needs every condition, and matches nothing without the contact', () => {
    const conditions = { contact_fields: [{ field: 'city' as const, op: 'equals' as const, value: 'pune' }, { field: 'company' as const, op: 'is_not_set' as const }] };
    const context: RoutingContext = { tagIds: new Set(), text: '', whatsappConfigId: null, withinWorkingHours: true, contactId: FIELD };
    expect(ruleMatches(conditions, context)).toBe(false);
    expect(ruleMatches(conditions, { ...context, contact: facts({ city: 'Pune' }) })).toBe(true);
    expect(ruleMatches(conditions, { ...context, contact: facts({ city: 'Pune', company: 'Acme' }) })).toBe(false);
  });
});
