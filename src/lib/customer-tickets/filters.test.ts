import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, filtersFromQuery, filtersToQuery, MAX_TICKET_SEARCH, parseTicketFilters, type TicketFilters } from './filters';

const M = '33333333-3333-4333-8333-333333333333';
const full: TicketFilters = { statuses: ['open', 'solved'], priority: 'high', assignedTo: M, teamId: M, overdue: true, q: 'lamp' };

describe('ticket filters (v2.2-e)', () => {
  it('go to the address and back unchanged', () => {
    for (const filters of [{}, full, { assignedTo: 'me' }, { assignedTo: 'none' }] as TicketFilters[])
      expect(filtersFromQuery(filtersToQuery(filters))).toEqual(filters);
  });

  it('drop unknown keys and bad values', () => {
    expect(parseTicketFilters({ statuses: ['done', 'open', 'open'], priority: 'huge', assignedTo: 'you', teamId: 'x', overdue: 'yes', q: '  ', accountId: M })).toEqual({ statuses: ['open'] });
    for (const raw of [null, 'x', [], 5]) expect(parseTicketFilters(raw)).toEqual({});
    expect(parseTicketFilters({ q: 'a'.repeat(500) }).q).toHaveLength(MAX_TICKET_SEARCH);
  });

  it('a saved view never keeps the search text', () => {
    const { q, ...rest } = full;
    expect(q).toBe('lamp');
    expect(parseTicketFilters(full, { saved: true })).toEqual(rest);
  });

  it('a cursor survives the trip with its microseconds, and anything else is refused', () => {
    const cursor = { active: true, createdAt: '2027-01-02T03:04:05.123456Z', id: M };
    expect(encodeCursor(cursor)).toMatch(/^[\w-]+$/);
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    const encode = (value: unknown) => btoa(JSON.stringify(value));
    for (const bad of ['', 'x', null, '%%%', encode([1, cursor.createdAt]), encode([2, cursor.createdAt, M]), encode([1, "now'); --", M]), encode([1, cursor.createdAt, 'nope']), 'a'.repeat(300)])
      expect(decodeCursor(bad), String(bad)).toBeNull();
  });
});
