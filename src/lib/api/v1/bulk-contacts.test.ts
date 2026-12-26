// v3.2-e: what a bulk contact update accepts. The writes are in v1-bulk.integration.test.ts.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseBulkBody } from './bulk-contacts';
import { apiV1ExtrasEnabled } from './extras-flag';

const bytes = (body: unknown) => new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
const parse = (...contacts: unknown[]) => parseBulkBody(bytes({ contacts }));
const refusal = (run: () => unknown): string => {
  try { run(); } catch (error) {
    expect(error).toMatchObject({ code: 'bad_request', status: 400 });
    return (error as Error).message;
  }
  throw new Error('accepted');
};
const id = randomUUID();
const row = { id, name: 'A' };

describe('bulk contact update body (v3.2-e)', () => {
  it('takes rows by id or phone and every field that can change', () => {
    expect(parse({ id: id.toUpperCase(), name: 'A', email: null, company: 'C', custom_fields: { City: 'Pune', Plan: null }, add_tags: [' VIP ', 'vip'], remove_tags: ['Old'] },
      { phone: '+91 98765-43210', name: '' })).toEqual([
      { id, name: 'A', email: null, company: 'C', custom_fields: { City: 'Pune', Plan: null }, add_tags: ['VIP'], remove_tags: ['Old'] },
      { phone: '919876543210', name: '' }]);
  });

  it.each(['opted_in', 'opted_out', 'opted_out_at', 'opted_in_at', 'opt_out_source', 'blocked', 'blocked_at', 'instagram_opted_out_at', 'sms_opted_in_at',
    'privacy_consent_at', 'owner_id', 'account_id', 'tags', 'constructor'])('refuses the whole call for the field %s', (field) => {
    expect(refusal(() => parse(row, { phone: '+919876543210', name: 'B', [field]: true }))).toBe(`contacts[1]: unknown field '${field}'`);
  });

  it('refuses 0 and 501 rows, and takes 500', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ id: randomUUID(), name: 'A' }));
    expect(refusal(() => parse())).toContain('1 to 500');
    expect(refusal(() => parse(...rows(501)))).toContain('1 to 500');
    expect(parse(...rows(500))).toHaveLength(500);
  });

  it('takes 100 different tags to add in one call and refuses 101', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: randomUUID(), add_tags: [`Tag ${i}`, 'tag 0'], remove_tags: [`Old ${i}`] }));
    expect(parse(...rows(100))).toHaveLength(100);
    expect(refusal(() => parse(...rows(101)))).toContain('at most 100 different tags');
  });

  it('refuses the same contact twice', () => {
    expect(refusal(() => parse(row, { id: id.toUpperCase(), name: 'B' }))).toContain('contacts[1]: this contact is in the call twice');
    expect(refusal(() => parse({ phone: '+919876543210', name: 'A' }, { phone: '+91 98765 43210', name: 'B' }))).toContain('twice');
  });

  it.each<[string, unknown]>([
    ['no contact named', { name: 'A' }], ['both id and phone', { ...row, phone: '+919876543210' }], ['id is no id', { id: '1', name: 'A' }],
    ['a national number', { phone: '9876543210', name: 'A' }], ['phone is a number', { phone: 919876543210, name: 'A' }], ['nothing to change', { id }],
    ['name is a number', { id, name: 5 }], ['a long name', { id, name: 'x'.repeat(201) }], ['custom_fields is a list', { id, custom_fields: ['a'] }],
    ['a custom value is a number', { id, custom_fields: { City: 5 } }], ['a long custom value', { id, custom_fields: { City: 'x'.repeat(1001) } }],
    ['too many custom fields', { id, custom_fields: Object.fromEntries(Array.from({ length: 51 }, (_, n) => [`f${n}`, 'x'])) }],
    ['no tag', { id, add_tags: [] }], ['a long tag', { id, remove_tags: ['x'.repeat(101)] }], ['a tag added and removed', { id, add_tags: ['VIP'], remove_tags: [' vip'] }],
    ['a NUL', { id, name: 'a\u0000b' }], ['half a surrogate pair', { id, custom_fields: { City: '\ud83d' } }], ['a row that is no object', 'x'], ['null', null],
  ])('refuses a row: %s', (_label, bad) => { expect(refusal(() => parse(bad))).toMatch(/^contacts\[0\]/); });

  it('keeps a whole emoji', () => { expect(parse({ id, name: 'Asha \u{1F600}' })[0].name).toBe('Asha \u{1F600}'); });

  it('refuses a body that is not exactly { contacts: [...] }', () => {
    for (const body of ['', 'x', [], { contacts: {} }, { contacts: [row], opted_in: true }]) refusal(() => parseBulkBody(bytes(body)));
    refusal(() => parseBulkBody(new Uint8Array([0x22, 0xff, 0x22])));
  });
});

it('API_V1_EXTRAS_ENABLED is on for exactly "true"', () => {
  expect([undefined, '', 'false', 'TRUE', '1', ' true', 'true'].map((value) => apiV1ExtrasEnabled({ API_V1_EXTRAS_ENABLED: value })))
    .toEqual([false, false, false, false, false, false, true]);
});
