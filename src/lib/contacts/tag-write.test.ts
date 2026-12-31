import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

const h = vi.hoisted(() => ({ marked: true, had: true, sql: [] as string[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/flows/contact-event-start', () => ({ queueFlowContactEvent: async () => undefined }));
vi.mock('@/lib/db/tenant', async (original) => ({
  ...(await original<typeof import('@/lib/db/tenant')>()),
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({
    $queryRaw: async (query: TemplateStringsArray | { sql: string }) => {
      const sql = 'sql' in query ? query.sql : query.join('?');
      h.sql.push(sql);
      if (sql.includes('ai_may_remove')) return h.marked ? [{ ok: true }] : [];
      if (sql.includes('DELETE FROM contact_tags')) return h.had ? [{ id: 'join-1' }] : [];
      return [];
    },
    $executeRaw: async (query: TemplateStringsArray | { sql: string }, ...values: unknown[]) => {
      h.sql.push(`${'sql' in query ? query.sql : query.join('?')} ${JSON.stringify(values)}`);
      return 1;
    },
  }),
}));

import { addContactTagIfAbsent, removeContactTag } from './tag-write';

interface FakeOptions {
  contact?: { id: string } | null;
  tag?: { id: string } | null;
  insertData?: { id: string } | null;
  insertError?: { code?: string; message: string } | null;
}

function fakeDb(options: FakeOptions = {}): DataClient {
  const contact =
    options.contact === undefined ? { id: 'contact-1' } : options.contact;
  const tag = options.tag === undefined ? { id: 'tag-1' } : options.tag;

  return {
    from(table: string) {
      const state = { operation: 'select' };
      const builder = {
        select() {
          return builder;
        },
        insert() {
          state.operation = 'insert';
          return builder;
        },
        eq() {
          return builder;
        },
        maybeSingle() {
          if (table === 'contacts')
            return Promise.resolve({ data: contact, error: null });
          if (table === 'tags')
            return Promise.resolve({ data: tag, error: null });
          if (table === 'contact_tags' && state.operation === 'insert') {
            return Promise.resolve({
              data:
                options.insertData === undefined
                  ? { id: 'join-1' }
                  : options.insertData,
              error: options.insertError ?? null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        },
      };
      return builder;
    },
  } as unknown as DataClient;
}

const input = {
  accountId: 'account-1',
  contactId: 'contact-1',
  tagId: 'tag-1',
};

describe('addContactTagIfAbsent', () => {
  it('returns true only when the join row was inserted', async () => {
    await expect(addContactTagIfAbsent(fakeDb(), input)).resolves.toBe(true);
  });

  it('treats an error-free insert as successful even without a returned row', async () => {
    await expect(
      addContactTagIfAbsent(fakeDb({ insertData: null }), input)
    ).resolves.toBe(true);
  });

  it('treats a unique violation as an idempotent duplicate', async () => {
    const db = fakeDb({
      insertData: null,
      insertError: { code: '23505', message: 'duplicate key' },
    });
    await expect(addContactTagIfAbsent(db, input)).resolves.toBe(false);
  });

  it('refuses contacts and tags outside the account', async () => {
    await expect(
      addContactTagIfAbsent(fakeDb({ contact: null }), input)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      addContactTagIfAbsent(fakeDb({ tag: null }), input)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('surfaces non-duplicate insert failures', async () => {
    const db = fakeDb({
      insertData: null,
      insertError: { code: '42501', message: 'permission denied' },
    });
    await expect(addContactTagIfAbsent(db, input)).rejects.toThrow(
      'Failed to add contact tag: permission denied'
    );
  });
});

describe('removeContactTag by the AI (v3.4-b)', () => {
  const deleted = () => h.sql.some((sql) => sql.includes('DELETE FROM contact_tags'));
  const activity = () => h.sql.filter((sql) => sql.includes('contact_activity'));
  beforeEach(() => { Object.assign(h, { marked: true, had: true, sql: [] }); });

  it('removes a tag that is marked at that moment, with a "by AI" row and no member', async () => {
    expect(await removeContactTag(fakeDb(), { ...input, byAi: true })).toBe(true);
    expect(activity()).toHaveLength(1);
    expect(activity()[0]).toContain('NULL');
    expect(activity()[0]).toContain('by');
    expect(activity()[0]).toContain('ai');
  });

  it('leaves a tag alone whose mark was taken off meanwhile, and writes no row for a tag the contact no longer has', async () => {
    h.marked = false;
    expect(await removeContactTag(fakeDb(), { ...input, byAi: true })).toBe(false);
    expect(deleted()).toBe(false);
    Object.assign(h, { marked: true, had: false, sql: [] });
    expect(await removeContactTag(fakeDb(), { ...input, byAi: true })).toBe(false);
    expect(activity()).toEqual([]);
  });

  it('asks nothing about the mark for a removal by a member or an automation', async () => {
    h.marked = false;
    expect(await removeContactTag(fakeDb(), input)).toBe(true);
    expect(h.sql.some((sql) => sql.includes('ai_may_remove'))).toBe(false);
    expect(activity()).toEqual([]);
  });
});
