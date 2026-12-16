import { describe, expect, it } from 'vitest';

import { consentDecision, extractFields, HookInputError, normaliseHookPhone, parseMapping, readPath } from './mapping';

const FIELD = '11111111-1111-4111-8111-111111111111';
const uuid = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;

describe('parseMapping', () => {
  it('accepts the documented shape and fills the default consent words', () => {
    expect(parseMapping({
      phone: ' lead.phone ', name: 'lead.name', email: 'email', dedupe: 'id', consent: { path: 'opt_in' },
      custom_fields: [{ field_id: FIELD, path: 'items.0.city' }], variables: { 1: 'lead.name', 20: 'id' },
    })).toMatchObject({
      phone: 'lead.phone', consent: { path: 'opt_in', truthy: expect.arrayContaining(['yes', 'true', '1']) },
      custom_fields: [{ field_id: FIELD, path: 'items.0.city' }], variables: { 1: 'lead.name', 20: 'id' },
    });
    expect(parseMapping({ phone: 'p', consent: { path: 'c', truthy: ['Agreed', 'agreed '] } }).consent?.truthy).toEqual(['agreed']);
  });

  it.each([
    ['no phone', {}],
    ['not an object', []],
    ['an unknown key', { phone: 'p', tags: 'x' }],
    ['an empty segment', { phone: 'a..b' }],
    ['a script-like path', { phone: 'a[0]' }],
    ['seven levels', { phone: 'a.b.c.d.e.f.g' }],
    ['__proto__', { phone: 'a.__proto__.b' }],
    ['constructor', { phone: 'constructor' }],
    ['prototype', { name: 'x.prototype', phone: 'p' }],
    ['21 custom fields', { phone: 'p', custom_fields: Array.from({ length: 21 }, (_, i) => ({ field_id: uuid(i), path: 'x' })) }],
    ['the same custom field twice', { phone: 'p', custom_fields: [{ field_id: FIELD, path: 'x' }, { field_id: FIELD, path: 'y' }] }],
    ['a custom field without an id', { phone: 'p', custom_fields: [{ field_id: 'x', path: 'x' }] }],
    ['variable 21', { phone: 'p', variables: { 21: 'x' } }],
    ['variable 0', { phone: 'p', variables: { 0: 'x' } }],
    ['no consent words', { phone: 'p', consent: { path: 'c', truthy: [] } }],
  ])('refuses %s', (_name, value) => {
    expect(() => parseMapping(value)).toThrow(new HookInputError('invalid_mapping'));
  });
});

describe('readPath', () => {
  const body = { a: { b: [{ c: ' x ' }, 5], n: null, yes: true }, big: 'z'.repeat(50) };
  it('reads nested values and list items as text', () => {
    expect(readPath(body, 'a.b.0.c')).toBe('x');
    expect(readPath(body, 'a.b.1')).toBe('5');
    expect(readPath(body, 'a.yes')).toBe('true');
    expect(readPath(body, 'big', 10)).toBe('z'.repeat(10));
  });
  it('finds nothing in objects, lists, null, missing keys and the prototype chain', () => {
    for (const path of ['a', 'a.b', 'a.n', 'a.zz', 'a.b.9', 'a.b.c', 'toString', 'a.hasOwnProperty', 'constructor', '__proto__.x'])
      expect(readPath(body, path)).toBeNull();
    expect(readPath('text', 'length')).toBeNull();
    expect(readPath(null, 'a')).toBeNull();
  });
});

describe('normaliseHookPhone', () => {
  it.each([
    ['+91 98765-43210', null, '+919876543210'],
    ['098765 43210', '91', '+919876543210'],
    ['9876543210', '91', '+919876543210'],
    ['919876543210', '91', '+919876543210'],
    ['919876543210', null, '+919876543210'],
    ['00919876543210', null, '+919876543210'],
    ['9876543210', null, null],
    ['12345', null, null],
    ['call me', '91', null],
    [null, '91', null],
  ])('%s with default code %s', (raw, code, expected) => {
    expect(normaliseHookPhone(raw, code)).toBe(expected);
  });
});

describe('extractFields', () => {
  const mapping = parseMapping({
    phone: 'phone', name: 'name', email: 'email', consent: { path: 'ok' }, dedupe: 'id',
    custom_fields: [{ field_id: FIELD, path: 'city' }], variables: { 1: 'name', 3: 'city' },
  });
  it('maps, clips and cleans the values', () => {
    const got = extractFields(mapping, { phone: '+919876543210', name: `a\u0000${'n'.repeat(300)}`, email: 'not an email', ok: 'YES', id: 7, city: 'Pune' }, null);
    expect(got).toMatchObject({ phone: '+919876543210', email: null, consent: true, dedupe: '7', custom: { [FIELD]: 'Pune' } });
    expect(got.name).toHaveLength(200);
    expect(got.name).not.toContain('\u0000');
    expect(got.variables).toHaveLength(3);
    expect(got.variables.slice(1)).toEqual(['-', 'Pune']);
  });
  it('puts a template value on one line and leaves the other values as posted', () => {
    const got = extractFields(mapping, { phone: '+919876543210', name: 'Asha', city: 'Flat 4,\r\n\tMG Road     Pune' }, null);
    expect(got.variables[2]).toBe('Flat 4, MG Road Pune');
    expect(got.custom[FIELD]).toContain('\n');
  });
  it('reads consent as yes, no or unknown', () => {
    const consent = (body: object) => extractFields(mapping, body, null).consent;
    expect([consent({ ok: true }), consent({ ok: 'no' }), consent({ ok: false }), consent({}), consent({ ok: {} })]).toEqual([true, false, false, null, null]);
  });
});

describe('consentDecision', () => {
  const contact = (over = {}) => ({ blocked_at: null, opted_out_at: null, opted_in_at: null, ...over });
  it.each([
    ['blocked', 'Utility', true, contact({ blocked_at: 'x' }), 'contact_blocked'],
    ['opted out, even with a yes in the post', 'Utility', true, contact({ opted_out_at: 'x' }), 'contact_opted_out'],
    ['marketing without a yes', 'Marketing', null, contact(), 'no_marketing_consent'],
    ['marketing with a no', 'MARKETING', false, contact(), 'no_marketing_consent'],
    ['marketing with a yes', 'Marketing', true, contact(), null],
    ['marketing with an earlier opt-in', 'Marketing', null, contact({ opted_in_at: 'x' }), null],
    ['utility without a yes', 'Utility', null, contact(), null],
  ])('%s', (_name, category, consent, state, expected) => {
    expect(consentDecision({ category, consent, contact: state })).toBe(expected);
  });
});
