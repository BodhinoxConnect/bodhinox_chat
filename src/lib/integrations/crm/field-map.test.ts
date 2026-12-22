import { describe, expect, it } from 'vitest';
import { buildCrmValues, cleanEmail, diffCrmValues, hashCrmValues, splitName, validateFieldMap } from './field-map';
import { hubspotAdapter } from './hubspot/adapter';

const CORE = hubspotAdapter.coreFields;
const contact = { name: ' Asha  Devi Rao ', phone: '+919876543210', email: ' Asha@Shop.Example ', company: 'Rao & Co', city: null };
const ids = Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
const fields = [{ name: 'size', label: 'Size', type: 'number' as const }, { name: 'note', label: 'Note', type: 'text' as const },
  ...ids.map((_, i) => ({ name: `f${i}`, label: `F${i}`, type: 'text' as const }))];

describe('CRM field map', () => {
  it('splits a name', () => {
    expect(splitName(contact.name)).toEqual({ first: 'Asha', last: 'Devi Rao' });
    expect(splitName('Asha')).toEqual({ first: 'Asha', last: '' });
    expect(splitName(null)).toEqual({ first: '', last: '' });
  });
  it('sends the core details and leaves out what is empty', () => {
    expect(buildCrmValues(CORE, contact, [], new Map())).toEqual({ firstname: 'Asha', lastname: 'Devi Rao', phone: '+919876543210', email: 'asha@shop.example', company: 'Rao & Co' });
  });
  it('uses the phone as first name and drops a bad email', () => {
    expect(buildCrmValues(CORE, { ...contact, name: ' ', email: 'not an email', company: '' }, [], new Map())).toEqual({ firstname: '+919876543210', phone: '+919876543210' });
    for (const bad of ['a@b', 'a b@c.de', '@c.de', 'a@c.de,b@c.de', null]) expect(cleanEmail(bad)).toBeNull();
  });
  it('adds the chosen fields, except text in a number field, and never over a core detail', () => {
    const map = [{ custom_field_id: ids[0], target: 'size', type: 'number' as const }, { custom_field_id: ids[1], target: 'note', type: 'text' as const },
      { custom_field_id: ids[2], target: 'phone', type: 'text' as const }];
    expect(buildCrmValues(CORE, contact, map, new Map([[ids[0], 'XL'], [ids[1], ' hello '], [ids[2], '123']]))).toMatchObject({ note: 'hello', phone: '+919876543210' });
    expect(buildCrmValues(CORE, contact, map, new Map([[ids[0], 'XL']]))).not.toHaveProperty('size');
    expect(buildCrmValues(CORE, contact, map, new Map([[ids[0], '42']]))).toHaveProperty('size', '42');
  });
  it('remembers what was sent as salted hashes and finds what changed', () => {
    const values = { email: 'asha@shop.example', city: 'Pune' }, hashes = hashCrmValues('link-1', values);
    expect(hashCrmValues('link-1', { ...values })).toEqual(hashes);
    for (const hash of Object.values(hashes)) expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hashCrmValues('link-2', values).email).not.toBe(hashes.email);
    expect(diffCrmValues(values, hashes, hashes)).toEqual({});
    expect(diffCrmValues(values, hashes, null)).toEqual(values);
    const next = { ...values, city: 'Goa' };
    expect(diffCrmValues(next, hashCrmValues('link-1', next), hashes)).toEqual({ city: 'Goa' });
  });
  it('validates what an admin saves', () => {
    const known = new Set(ids), pair = (i: number, target: string) => ({ custom_field_id: ids[i], target });
    expect(validateFieldMap([pair(0, 'size')], known, fields)).toEqual([{ ...pair(0, 'size'), type: 'number' }]);
    expect(validateFieldMap([], known, [])).toEqual([]);
    for (const bad of [null, {}, [null], [pair(0, 'size'), pair(1, 'size')], [pair(0, 'size'), pair(0, 'note')], [pair(0, 'phone')], [pair(0, 'unknown')],
      [{ custom_field_id: 'x', target: 'size' }], ids.map((_, i) => pair(i, `f${i}`))]) expect(validateFieldMap(bad, known, fields)).toBeNull();
    expect(validateFieldMap(ids.slice(0, 20).map((_, i) => pair(i, `f${i}`)), known, fields)).toHaveLength(20);
  });
});
