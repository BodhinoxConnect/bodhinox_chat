import { beforeEach, describe, expect, it, vi } from 'vitest';

// Automations, flows, forms, AI goals and the v1 API write custom fields through
// writeContactField: a number, date or choice field only takes a value of its type.
const h = vi.hoisted(() => ({ written: [] as unknown[][], definition: null as Record<string, unknown> | null, old: null as string | null }));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
const events = vi.hoisted(() => ({ queue: vi.fn(async () => undefined) }));
vi.mock('./tag-write', () => ({ queueContactEvent: events.queue }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      // A built-in field is read with Prisma.sql (an object), a custom one with a plain template.
      $queryRaw: async (query: TemplateStringsArray | { sql: string }) =>
        'sql' in query || !query.join('?').includes('FROM contacts') ? [{ value: h.old }] : [{ id: CONTACT }],
      $executeRaw: async (query: TemplateStringsArray | { values: unknown[] }, ...values: unknown[]) => {
        h.written.push(Array.isArray(query) ? values : (query as { values: unknown[] }).values);
        return 1;
      },
    }),
}));

import { fillEmptyContactField, writeContactField } from './field-write';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONTACT = '22222222-2222-4222-8222-222222222222';
const FIELD = '33333333-3333-4333-8333-333333333333';

const db = {
  from: () => {
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: h.definition, error: null }) };
    return chain;
  },
} as never;

const write = (value: string) => writeContactField(db, ACCOUNT, CONTACT, `custom:${FIELD}`, value);

describe('writeContactField with typed custom fields', () => {
  beforeEach(() => {
    h.written = [];
    h.old = null;
    events.queue.mockClear();
  });

  it('refuses a value that is not a number for a number field', async () => {
    h.definition = { id: FIELD, field_type: 'number', field_options: null };
    expect(await write('lots')).toBe(false);
    expect(h.written).toEqual([]);
  });

  it('stores a number field value in its normal form', async () => {
    h.definition = { id: FIELD, field_type: 'number', field_options: null };
    expect(await write(' +0042 ')).toBe(true);
    expect(h.written[0]).toContain('42');
  });

  it('stores a choice with the field\'s own spelling and refuses other values', async () => {
    h.definition = { id: FIELD, field_type: 'choice', field_options: ['Starter', 'Growth'] };
    expect(await write('growth')).toBe(true);
    expect(h.written[0]).toContain('Growth');
    expect(await write('Enterprise')).toBe(false);
    expect(h.written).toHaveLength(1);
  });

  it('writes a text field value as given', async () => {
    h.definition = { id: FIELD, field_type: 'text', field_options: null };
    expect(await write('  any text ')).toBe(true);
    expect(h.written[0]).toContain('  any text ');
  });
});

describe('fillEmptyContactField', () => {
  const custom = `custom:${FIELD}`;
  const fill = (field: string, value: string) => fillEmptyContactField(db, ACCOUNT, CONTACT, field, value);
  beforeEach(() => {
    h.written = [];
    h.old = null;
    h.definition = { id: FIELD, field_type: 'text', field_options: null };
    events.queue.mockClear();
  });

  it.each(['email', custom])('fills an empty %s field and queues its event', async (field) => {
    expect(await fill(field, 'new@x.test')).toBe('written');
    h.old = '  ';
    expect(await fill(field, 'new@x.test')).toBe('written');
    expect(h.written).toHaveLength(2);
    expect(events.queue).toHaveBeenCalledTimes(2);
  });

  it.each(['name', 'email', 'company', custom])('leaves a %s that has a value alone: no write, no event', async (field) => {
    h.old = 'Old@x.test';
    expect(await fill(field, 'new@x.test')).toBe('different');
    expect(await fill(field, ' Old@x.test ')).toBe('same');
    expect(h.written).toEqual([]);
    expect(events.queue).not.toHaveBeenCalled();
  });

  it('compares name, email and company without case or repeated spaces, custom fields with them', async () => {
    h.old = 'Old@x.test';
    expect(await fill('email', 'old@X.test')).toBe('same');
    expect(await fill(custom, 'old@X.test')).toBe('different');
    h.old = 'Ana  Lopez';
    expect(await fill('name', 'ana lopez')).toBe('same');
    expect(await fill('company', 'ANA Lopez ')).toBe('same');
    expect(await fill('name', 'Ana')).toBe('different');
  });

  it('refuses a field a form may not write, a value that does not fit and an unknown contact id', async () => {
    expect(await fill('phone', '+14155550100')).toBe('refused');
    h.definition = { id: FIELD, field_type: 'number', field_options: null };
    expect(await fill(custom, 'lots')).toBe('refused');
    expect(await fillEmptyContactField(db, ACCOUNT, 'nope', 'email', 'a@x.test')).toBe('refused');
    expect(h.written).toEqual([]);
  });

  it('runs onWrite in the write only: not for a value it left alone, and a throw stops the write (v3.4-b)', async () => {
    const onWrite = vi.fn(async () => undefined);
    const fill = (value: string) => fillEmptyContactField(db, ACCOUNT, CONTACT, 'name', value, { onWrite });
    h.written = [];
    h.old = 'Asha';
    expect([await fill('asha'), await fill('Ravi')]).toEqual(['same', 'different']);
    expect(onWrite).not.toHaveBeenCalled();
    h.old = null;
    expect(await fill('Ravi')).toBe('written');
    expect(onWrite).toHaveBeenCalledTimes(1);
    h.written = [];
    onWrite.mockRejectedValue(new Error('decided'));
    await expect(fill('Ravi')).rejects.toThrow();
    await expect(writeContactField(db, ACCOUNT, CONTACT, 'company', 'Acme', { onWrite })).rejects.toThrow();
    expect(h.written).toEqual([]);
  });

  it('writeContactField still replaces a value and answers true or false', async () => {
    h.old = 'old@x.test';
    expect(await writeContactField(db, ACCOUNT, CONTACT, 'email', 'new@x.test')).toBe(true);
    expect(await writeContactField(db, ACCOUNT, CONTACT, custom, 'new')).toBe(true);
    expect(h.written).toHaveLength(2);
    expect(events.queue).toHaveBeenCalledTimes(2);
    expect(await writeContactField(db, ACCOUNT, CONTACT, 'phone', '1')).toBe(false);
  });
});
